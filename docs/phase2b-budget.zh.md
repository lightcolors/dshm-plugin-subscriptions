# B1 · 切换模型时的自动压缩预算审计

**结论：8 个供应商的 36 个内置目录项均有有效预算，无需全局降低预留。** 在未做单独设置、未发现远端模型目录时，Copilot 的 128,000 窗口从 46,464 起就会触发压力检查，Claude Haiku 4.5 的 200,000 窗口则从 70,464 起触发。这是宿主为输出和后续步骤留空间的结果，不能据此断言压缩错误或服务商拒绝请求。

## 验证范围与方法

- 使用 DSHM `0.3.0-rc.4+dshm.50` 随附的 `@deepseek-ai/dsh-compaction-basic`。检查了 `dsh-base/cordis.patch.yml` 和 `dsh-web-app/presets/standard.patch.yml`：两者挂载此引擎时均未指定模型策略。实际实例无参解析为 `auto=true`、阈值比例 0.8、额外预留 65,536、保留比例 0.16、模型策略为空。**这是随包标准预设，不是从用户配置读取的值。**
- [离线脚本](../scripts/manual/check-model-budget.mjs) 在内存中导出 [开发仓库的目录解析器](../src/index.ts)，不调用插件入口 `apply()`；关闭远端发现，不加载存储，禁止获取令牌和联网。对每个目录项运行实际适配器的 `resolveOwnModel`，把其能力传给宿主 `agent/pre-step` 切换钩子。
- 用合成计量值测试每个阈值两侧。低 1 token 时通过；等于阈值时因故意不提供可压缩节点，宿主以 `MODEL_SWITCH_COMPACTION_FAILED` 和 `no safe compaction range` 拒绝。36 × 2 个边界符合预期。此处用拒绝证明触发检查，**不代表真实长历史一定会失败**：可能先裁剪工具结果或找到可摘要范围。未测试摘要质量、服务端容量或真实令牌计量精度。

## 预算如何确定

宿主 `dsh-compaction-basic/src/index.ts` 的 `switchedHeader`、`reservedCompletionTokens` 和 `compactPressure` 结合 `src/config.ts` 的 `resolveCompactSpec` 决定有效值。设窗口为 W，输出预留为 O，标准预设下：

```text
消息预算 M = W − O
触发阈值 T = floor(min(0.8 × W, M − 65,536))
保留目标 R = floor(0.16 × M)
必须同时满足 M > 0、M − 65,536 > 0、R < T
```

切换时旧模型自动补的 `maxTokens` 不继承；调用方显式设置的上限仍保留，否则取目标 `defaultMaxTokens`，再缺失则按 0 预留。引擎自身的摘要 `maxTokens` 与 O 是不同字段。下表单位均为 token，R 是摘要选区的保留目标，不是另一个应从 T 扣除的额度。

| 静态目录分组 | 项数 | W | O | T | R |
|---|---:|---:|---:|---:|---:|
| Codex | 3 | 400,000 | 8,192 | 320,000 | 62,689 |
| Claude Opus / Sonnet / Fable | 4 | 1,000,000 | 128,000 | 800,000 | 139,520 |
| Claude Haiku 4.5 | 1 | 200,000 | 64,000 | 70,464 | 21,760 |
| Grok | 3 | 256,000 | 32,000 | 158,464 | 35,840 |
| Copilot | 4 | 128,000 | 16,000 | 46,464 | 17,920 |
| Google AI Ultra | 6 | 1,048,576 | 65,536 | 838,860 | 157,286 |
| Kimi：普通版、K3、两款 K3.1 | 4 | 1,048,576 | 未声明 | 838,860 | 167,772 |
| Kimi：Coding Highspeed、K3 256K | 2 | 262,144 | 未声明 | 196,608 | 41,943 |
| GLM | 3 | 1,000,000 | 128,000 | 800,000 | 139,520 |
| Qwen：千问系列 | 5 | 1,000,000 | 131,072 | 800,000 | 139,028 |
| Qwen 路由的 `deepseek-v4-pro`，非宿主内置 DeepSeek | 1 | 1,000,000 | 393,216 | 541,248 | 97,085 |

Kimi 的“未声明”仅表示静态目录未提供输出预留，不能解释为不能输出或不限长度。远端目录或显式上限会改变计算。以估算历史 250,000 为例，静态 Codex 与 Google 均在阈值以下，但切到 Kimi 256K 已达到压力阈值；应按目标预算重新估算，不能沿用旧模型的百分比。

## 现有覆盖机制与风险

1. [模型目录](../src/index.ts) 的 `models.<provider>` 可替换静态列表；非空自定义列表关闭对应发现，Google 显式空列表也生效。没有覆盖时，远端或已缓存的模型资料可能改变实用预算。[Claude](../src/providers/claude.ts) 和 [Copilot](../src/providers/copilot.ts) 的默认输出不超过已发现上限；[Google](../src/providers/google-ai-ultra.ts) 的默认值不超过 65,536。[Chat 系列](../src/providers/chat-subscription.ts) 根据找到的目录项返回可选窗口和输出，缺窗口时自动压缩无法按目标定价。
2. [偏好校验](../src/provider-settings.ts) 只允许 Codex 提供供应商级 `contextWindow` 和 `defaultMaxTokens`；Codex 与 Grok 支持按模型覆盖 `contextWindows`。[Codex](../src/providers/codex.ts) 先取模型特例，再取供应商级窗口，再取发现或配置的默认窗口，不超过声明最大值；模型项 `maxTokens` 优先于供应商预留，最后回退 8,192。此值是本地预留，不是 API 强制生成上限。[Grok](../src/providers/grok.ts) 同样受最大窗口约束。正整数校验不保证组合满足宿主压缩约束。
3. [模型池](../src/providers/pool.ts) 对可用成员分别取已知窗口与已知输出上限的最小值，忽略缺失项。不能把某个成员的独立阈值当作整个池的阈值。宿主 `modelPolicies` 精确匹配请求的 `provider` 和 `model`，独立账号、池或别名路由需要核实实际请求标识。订阅插件不替用户写入宿主 `headroomTokens` 或 `retainTokens`。

以下是**合成的覆盖值**，不是内置 36 项的默认故障。五个预检断言均通过：

| Codex 模拟条件 | 结果 |
|---|---|
| W=65,536，O=8,192 | 压力预算为负，即使历史只有 1 token 也无法切换。 |
| W=81,920，O=8,192 | T=8,192，R=11,796，保留目标超过阈值，仍无法切换。 |
| W=128,000，显式 O=131,072 | 没有消息预算；只改额外预留无效。 |
| W=65,536，O=8,192，仅该目标预留 4,096 | 52,427 放行；52,428 达到压力阈值。该预留只作对照，不是通用推荐。 |

**建议**：先确认目标路由解析出的 W、O 以及显式上限来源，再核对宿主该路由的额外预留和保留目标。若 `M ≤ 0`，先处理不兼容的显式输出上限；若 `R ≥ T`，仅减小触发比例反而可能更差。确有必要时再针对该模型调整宿主策略，保留工具和下轮输入的余量。不要为消除报错虚增上下文窗口，也不要把托管标准预设的预算误当成线上实测值。

## 离线复核

在开发仓库根目录、具备项目依赖和 `DSH_INSTALL_DIR` 的隔离环境执行。此处使用 Node 26.13.0 和现有的本机隔离脚本（临时 HOME，禁止外网）。其他环境可使用等价隔离设置；需要支持 `node:module.registerHooks`。

```sh
. .worktrees/phase2a/env.sh
b=.worktrees/phase2b-budget
mkdir -p "$b"
node node_modules/typescript/bin/tsc -p tsconfig.json --outDir "$b/lib"
node --check scripts/manual/check-model-budget.mjs
node scripts/manual/check-model-budget.mjs "$b/lib" > "$b/result.json"
```

结果 JSON 含宿主默认策略、逐模型 ID、窗口、输出预留、阈值和保留目标。变更宿主或模型声明后应重新编译复测，不能直接沿用本表。
