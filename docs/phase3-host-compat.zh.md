# 第三阶段 · 宿主升级兼容性复核

2026-12-25 · HarmonyOS arm64 · `+dshm.50` → `+dshm.51`

**在 `.51` 上，订阅插件的注册、配置、诊断 RPC 和静态模型预算通过离线复测。内置 DeepSeek 的跨路由推理隔离仍未通过。** 没有证据支持为这次升级放宽插件版本要求、降低全局压缩预留，或把某次真实 WebSocket 断线归因于宿主。需要严格隔离时，切回内置 DeepSeek 请新开会话，只复制允许共享的正文。

## 版本与证据边界

- `1.2.2` 是用户报告的 **DSHM 应用版本**，未独立读取系统包版本。随包核心清单 `coreVersion` 为 `0.3.0-rc.4+dshm.51`，`profile` 为 `ondevice`。Host Inspect `Runtime.getVersion()` 和 CLI `@deepseek-ai/dsh` 清单均为 **`0.3.0-rc.4`**，这是版本门禁的依据；`.51` 不是新的 DSH 预发布版本。
- 当前核心目录只见 `.51`。`.50` 依据[候选版验收单](../releases/0.11.2-local.3-rc.1/README.zh.md)、[切换记录](./upstream/deepseek-route-isolation.zh.md)和[预算报告](./phase2b-budget.zh.md)，不是本次安装或重跑旧宿主。两者可比较相同归档、相同输入下的观测，不能据此认定整个核心、网络栈或外壳未变。[此前实机验收](../releases/0.11.2-local.3-rc.1/ACCEPTANCE.zh.md)和本次离线验证分开计。
- 随包 `docs/upgrade-guide` 未提供总索引或 `v0.3.0-rc.4` 条目，目录最高为 `v0.3.0-rc.2`。没有适用于这两个同版构建之间的迁移条目；未把更早版本的指南当作 `.51` 变更记录。以下依据运行时契约、随包源码和离线探针，不是逐文件差异审计。

## 插件接口与依赖

| 检查点 | `.51` 实测及限制 |
| --- | --- |
| 挂载 | Inspect `Config.listConfigs` 按包名查得一个 `llm-subscriptions` 条目；Client `Slots.listSubTree` 的 `settings.section` 中 `subscriptions` 为 active。只能证明检查时有条目和设置入口，不能证明已装包等于某份开发构建。 |
| 模型与工具 | `Service.listService('llm')` 仍有 `registerAdapter` 及句柄的 `replace`、`listProviders`、`listModels`、`resolveModelInfo`、`prepareCall`、`stream`。随包 `dsh-web` 仍有 `registerSearchProvider`；`dsh-tools` 的 `register` 和限定在 `agent.ctx` 的 `restrict` 与[插件注册点](../src/index.ts)一致。未实际调用搜索、生成或账号服务。 |
| 版本门禁 | [开发清单](../package.json)和 `0.11.2-local.2` 未声明 `engines.dsh`，5 个 DSH peer 的范围均含 `>=0.3.0-0`；`0.11.2-local.3-rc.1` 明确要求 `^0.3.0-rc.4`。两种均接受当前 DSH。无需豁免。 |
| 宿主包 | `dsh-attachment`、`dsh-home-paths`、`dsh-llm`、`dsh-tools`、`dsh-web` 及客户端注入的 renderer、settings、locale 均为 `0.3.0-rc.4`，开发依赖为 `0.3.0-rc.1`。Cordis / Schemastery 宿主为 `4.2.1 / 3.20.1`，仓库为 `4.2.0 / 3.20.0`。7 个 peer 的宿主版本均满足声明。 |
| 传输依赖 | 插件依赖 `undici ^7.0.0`；离线加载使用仓库 `7.29.0`，不能拿核心解析到的 `8.12.4` 替代。这不是对用户当前安装目录内依赖的测量。 |

**发现并复测了一处验收脚本兼容问题。** 此环境的 `DSH_INSTALL_DIR` 指向 CLI 包，依赖提升在核心根目录。旧脚本拼接 CLI 下的 `node_modules`，读取 Cordis 清单时报 `ENOENT`，不是插件缺包。[修正后的检查器](../scripts/manual/check-local-rc.mjs)从锚点用 `findPackageJSON` 解析依赖，并直接读取 CLI 版本；默认 CLI 和核心根两个锚点均通过。

校验[原包摘要](../releases/0.11.2-local.3-rc.1/SHA256SUMS)后，在独立 Cordis 上下文依次加载 `local.2 → local.3-rc.1 → local.2`，每次均注册 8 个供应商，RPC 数为 `27 → 28 → 27`。新增的是 `accountDiagnostics`；配置对照、`codexMetrics` 内存请求和客户端工厂导出均通过，每次卸载后适配器与路由归零。这里用宿主 LLM、模拟连接和 VM 中的客户端模块，不是覆盖安装、浏览器渲染或对新候选包的验收。

### 能否定位最近一次断线？

**本轮用户提供的报错片段包含 `1006`、零帧、完整输入、无输出；未直接从宿主取得事件记录。** [诊断 RPC](../src/auth/rpc.ts) 通过 `connection.fetch.register` 注册，不是 Inspect 可调用的业务 Service。只读 Inspect 不返回当前事件值。`local.2` 的 `codexMetrics` 仅有累计值；`local.3-rc.1` 可在 `diagnostics.recent` 查找最新 `kind=closed` 的时间、帧数、是否已有输出及可选关闭码，不记录原始关闭原因文本。该归档最多保留跨账号的 12 条近期事件，重载或滚动淘汰后可能已无记录，不能唯一关联到某次会话。没有读取个人会话、配置、凭据或真实业务请求；不能判断现场是超时、服务端关闭、链路变化还是其他原因。

## 同一组离线探针

| 项目 | `.51` 结果及与 `.50` 的对照 |
| --- | --- |
| 内置 DeepSeek 出站 | [切换探针](../scripts/manual/check-deepseek-switch.mjs)在模拟 `fetch` 处截获请求并返回 400，不向外发送。Codex、Google AI Ultra、Kimi、同服务商另一模型四组历史的异源推理标记仍出现 **4/4**；测试签名未带出，同路由签名、正文和工具配对保留。普通模式报告现象并退出 0，`--require-isolation` 断言 `4 !== 0`、退出 **1**，与旧记录一致。仅当输入历史包含这些块时触发，不证明任何真实内容已发出。 |
| 工具与推理档位 | 并行结果反序可序列化；缺项、孤立、同批重号、重复结果、整批未返回五种不完整历史均在发送前被拒绝。目标样例默认 `high`，接受 `off`，明确指定 `xhigh` 时拒绝。 |
| 自动压缩 | 内置 DeepSeek 模拟窗口 128,000、输出预留 1,024，61,439 放行、61,440 进入压力检查；32,768 窗口用默认额外预留无预算，仅该样例调至 4,096 后放行。与旧记录一致。 |
| 订阅静态模型 | [预算探针](../scripts/manual/check-model-budget.mjs)覆盖 8 个供应商、36 个目录项，72 个阈值边界及 5 个覆盖条件全部符合预期。宿主引擎默认 `auto=true`、比例 `0.8`、额外预留 `65,536`、保留比例 `0.16`、无模型策略。Copilot 阈值仍为 46,464，Codex 为 320,000。默认仓库解析及额外将 `@deepseek-ai/*` 导入指向宿主两次输出均与留存的上一阶段预算 JSON 逐字节相同。 |

预算 JSON 的 SHA-256：`48770e7fe4ebbed702e95adedf69fbba1bb8bd58ad4a4275839a1820cbecc346`。该值对应本轮目录与格式，不是所有未来目录的固定断言。预算探针禁用目录发现，以合成计量且无可摘要节点触发 `agent/pre-step`；达到阈值时报 `MODEL_SWITCH_COMPACTION_FAILED` 是预期信号，不代表真实长会话会失败。未测线上窗口、摘要质量或持久化恢复。

**修复归属。** 宿主 `dsh-llm/src/index.ts` 的 `forAdapter` 按适配器移除异源 `replayState`，不删除正文块；`dsh-llm-deepseek/src/serialize.ts` 的 `assistant()` 仍将无签名的 `reasoning` 映射成 `thinking`。`.51` 序列化源码的 Git blob 为 `23e6df0da06dcd12c8fa62f44ab8f0df04ccadf9`，前缀与[旧候选补丁](./upstream/deepseek-route-isolation.patch)一致。[序列化单测](../scripts/manual/check-deepseek-serializer.mjs)在原始副本首组即失败；仅给临时副本打补丁后，五类异源、有无回放、纯推理轮次及同路由签名对照全部通过。此结果只支持在上游修复，不代表运行中宿主已修复，也不是账号级隔离。未发现另需订阅插件兼容分支的证据。

## 离线复核命令

在仓库根目录，用有项目依赖的 Node `26.13.0` 和 `.51` 的 CLI 锚点执行。以下以独立临时目录、空环境和 Node 权限模型限制文件写入并禁止网络。`LD_LIBRARY_PATH` 和核心的 Zod 本地化文件是本机布局细节。两条注明预期失败的命令应核对错误内容，不要把任意非零退出都当作复现。

```sh
set -eu
r=.worktrees/phase3-host/recheck-$$
b="$PWD/$r"
core="${DSH_INSTALL_DIR%/node_modules/*}"
h="$core/node_modules"
mkdir -p "$b/home"
run() {
  env -i HOME="$b/home" TMPDIR="$b/home" DSH_HOME="$b/home" \
    DSH_INSTALL_DIR="$DSH_INSTALL_DIR" PATH="$PATH" LD_LIBRARY_PATH=/system/lib64:${LD_LIBRARY_PATH:-} \
    node --permission --allow-fs-read="$PWD" --allow-fs-read="$h" \
    --allow-fs-read="$core/dshm-zod-4.6.6-locales.mjs" --allow-fs-write="$b" "$@"
}
run node_modules/typescript/bin/tsc -p tsconfig.json --outDir "$b/lib"
run scripts/manual/check-model-budget.mjs "$b/lib" > "$b/budget.json"
run scripts/manual/check-deepseek-switch.mjs
# .51 预期严格隔离失败：Host isolation is incomplete，4 !== 0
run scripts/manual/check-deepseek-switch.mjs --require-isolation || test "$?" = 1

# 仅在临时目录中复核宿主源码与候选补丁
cat > "$b/host.mjs" <<'JS'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
const parentURL = pathToFileURL(process.env.DSH_INSTALL_DIR + '/package.json').href
registerHooks({ resolve(s,c,next) { return next(s,s.startsWith('@deepseek-ai/') ? {...c,parentURL} : c) } })
JS
run --import "$b/host.mjs" scripts/manual/check-model-budget.mjs "$b/lib" > "$b/host-budget.json"
sha256sum "$b/budget.json" "$b/host-budget.json"
src="$b/packages/llm/llm-deepseek/src"
mkdir -p "$src"
for f in serialize.ts replay.ts; do cp "$h/@deepseek-ai/dsh-llm-deepseek/src/$f" "$src/"; done
git hash-object "$src/serialize.ts"
probe() { run --import "$b/host.mjs" scripts/manual/check-deepseek-serializer.mjs "$src/serialize.ts"; }
probe || test "$?" = 1  # 原版预期多出 foreign-marker
git apply --check --directory="$r" docs/upstream/deepseek-route-isolation.patch
git apply --directory="$r" docs/upstream/deepseek-route-isolation.patch
probe
```

如持有原始两份归档，先按验收单校验摘要，再在同一临时环境中执行下列命令。仅有源码而无归档时跳过本项，不要用重建包冒充历史基线。

```sh
archive=releases/0.11.2-local.3-rc.1
for v in 0.11.2-local.2 0.11.2-local.3-rc.1; do
  mkdir -p "$b/rc/$v"
  tar -xzf "$archive/dsh-plugin-subscriptions-$v.tgz" -C "$b/rc/$v"
done
run scripts/manual/check-local-rc.mjs "$b/rc"
(DSH_INSTALL_DIR="$core"; run scripts/manual/check-local-rc.mjs "$b/rc")
```
