# 切换到 DeepSeek 时，历史推理文本未按服务商和模型隔离

2026-12-25 · 本地上游建议，未提交、未安装。运行时版本 `0.3.0-rc.4`，DSHM 构建 `+dshm.50`。仅使用合成事件和模拟网络响应，不读取用户会话、账号或配置。

## 复现和预期

从 Codex、Google AI Ultra、Kimi 以及同一 DeepSeek 服务商的其他模型切换到 `deepseek-account/deepseek-flash`。前一轮助手内容包含合成 `reasoning` 标记、正文和工具调用，工具结果完整。通过宿主 `deriveEventMessage` 派生历史、冻结并标记请求，由 `LlmRuntime.prepareCall` 的一次性流交给真实 DeepSeek 适配器。模拟 `fetch` 在发送前捕获请求并立即返回 400；这里验的是出站内容，不是服务端响应。

- 预期：只在来源和目标的 provider、model 均一致时投递历史推理；保留其他路由的正文与工具配对，存储历史不变。
- 实际：4/4 请求保留了异源推理标记，不含测试签名。正常同路由的签名对照通过。只有当传入历史本身含有推理文本时才会触发；不表示真实会话已经对外发送过这些内容。
- 原因：`dsh-llm/src/index.ts` 的 `forAdapter` 删除异适配器回放状态，但不删除内容块。`dsh-llm-deepseek/src/serialize.ts` 的 `assistant()` 为每个 `reasoning` 块构建 `thinking`，即使没有签名。`readReplay` 只负责元数据校验。

## 建议修复

见 [单文件候选补丁](./deepseek-route-isolation.patch)。仅在 DeepSeek 出站序列化时检查来源，非同路由跳过推理块；不改写事件、索引、工具 ID、正文或其他适配器。同一路由仍走现有签名验证。路由相同不等于同一账号；该补丁不承诺账号隔离，也不会清理已经写进普通文本或摘要的内容。

不在订阅插件里替换内置适配器：`agent/pre-step` 只能更换待入队的用户消息；`agent/request` 只返回调用配置；`llm/stream` 接收冻结的循环请求，`next()` 不接受替换历史。短路可以阻止整次调用，却无法无损透传已准备的请求。DeepSeek 请求扩展接收不可变副本，只能贡献未占用的字段。故未采用全局拦截、二次派发或修改历史。

## 离线验证

在有 `DSH_INSTALL_DIR` 的 DSH 开发环境中，执行以下命令。首条输出诊断结果；第二条在原版检测到异源推理时应失败，适合宿主升级后的隔离验收。

```sh
node scripts/manual/check-deepseek-switch.mjs
node scripts/manual/check-deepseek-switch.mjs --require-isolation
```

在依赖齐备的上游独立源码检出中（不要操作正在运行的安装目录），以支持 TypeScript 类型剥离的 Node 运行，`PLUGIN` 指向本订阅插件开发仓库：

```sh
git apply --check "$PLUGIN/docs/upstream/deepseek-route-isolation.patch"
node "$PLUGIN/scripts/manual/check-deepseek-serializer.mjs" packages/llm/llm-deepseek/src/serialize.ts
# 上述原版断言应失败。审阅补丁后，仅在独立检出中应用并复测：
git apply "$PLUGIN/docs/upstream/deepseek-route-isolation.patch"
node "$PLUGIN/scripts/manual/check-deepseek-serializer.mjs" packages/llm/llm-deepseek/src/serialize.ts
```

本地以宿主自带的序列化和回放源码副本对照，依赖解析到同一版宿主。原版复现失败，候选版通过五种来源不匹配（含异服务商同名模型）、有无回放状态、纯推理轮次和同路由签名对照。补丁正反向适用性检查通过。尚未构建完整上游或在线验收。上游合入前仍需复跑其原生测试并验证工具续接。

## 其他切换边界（与推理补丁独立）

| 场景 | 离线观察与处理方式 |
|---|---|
| 推理强度 | 省略时使用目标模型默认值（测试为 `high`），显式 `off` 通过，显式 `xhigh` 在准备阶段报 `UNSUPPORTED_REASONING_EFFORT`。不要静默套用来源档位。 |
| 工具历史 | 完整的并行结果即使反序也能序列化。缺一项、孤立结果、同批重号、重复结果、整批未返回五种情况都在发送前报 `INVALID_REQUEST`。不要猜测结果或重放操作。 |
| 小窗口切换 | 实测 `BasicCompactionEngine` 的预步钩子，模拟计量且没有可压缩节点。128,000 窗口、默认输出上限 1,024、预留 65,536，阈值 61,440。低一令牌放行，达到阈值时无安全范围，拒绝切换。 |
| 预留过大 | 32,768 窗口配默认预留，即便估算仅 1 个令牌也会因无预算而失败；仅在测试中为该模型设置 4,096 预留后放行。前一模型自动给出的输出上限会被清除，显式设置的过大上限仍会阻止切换。 |

阈值按 `floor(min(窗口 × 阈值比例, 窗口 − 输出上限 − 预留))` 计算，保留历史预算还须小于阈值。上述数值是实验输入，不是用户配置或通用推荐。未模拟整段自动摘要成功、重试或界面操作。下一阶段应在真实切换序列下检查压缩、缓存失效与失败恢复。
