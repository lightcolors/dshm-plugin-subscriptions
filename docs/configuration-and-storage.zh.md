# 配置与本地存储

[English](./configuration-and-storage.md) | 中文 · [文档索引](./README.zh.md) · [README](../README.zh.md)

本文档说明插件的 YAML 配置、环境变量和本地存储。下文的 `~/.dsh` 代表宿主使用的 DSH 主目录，鸿蒙设备上的实际位置可能不同。包名变更不会改变其下的 `plugins/subscriptions/` 数据目录。

界面中管理的账号别名、账号池模型白名单与独立账号模型入口，请参阅[账号与模型管理](./account-management.zh.md)。账号池调度与限流策略，请参阅[模型池、付费额度兜底与限流处理](./pool-and-rate-limits.zh.md)。

## 插件 YAML 配置

以下示例描述 `dshm-plugin-subscriptions` 的 `llm-subscriptions` 配置条目。迁移旧版时不要重复添加条目。所有字段均由 `src/index.ts` 中的 Schemastery `Config` Schema 校验。切换版本前请先看[本地构建和迁移说明](./development.zh.md)。

```yaml
- id: llm-subscriptions
  name: dshm-plugin-subscriptions
  config:
    providers: [codex, claude, grok, copilot, google-ai-ultra, kimi, glm, qwen]
    # glm:
    #   station: bigmodel
    # codexClientVersion: '0.153.4'
    # codexRequestZstd: true
    # codexTransport: websocket-cached
    # codexNativeCompact: true
    streamIdleTimeoutMs: 300000
    claudePromptCacheTtl: 5m
    claudeDeferTools: []
    rateLimit:
      wait: true
      maxWaitMs: 21600000
    # models:
    #   codex:
    #     - { id: gpt-5.6-sol, name: GPT-5.6 Sol, contextWindow: 272000, inputModalities: [text, image] }
    #   copilot:
    #     - { id: gpt-5.6-sol, wire: responses }
    # googleAiUltra:
    #   clientId: '...'
    #   clientSecret: '...'
    #   baseURL: 'https://generativelanguage.googleapis.com/v1beta'
    pool:
      enabled: true
      strategy: quota_aware
      switchMargin: 2
      autoAccounts: true
      cooldown: true
      # families: {}
      # tiers: {}
```

### 顶层配置项

| 配置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `providers` | `('codex' \| 'claude' \| 'grok' \| 'copilot' \| 'google-ai-ultra' \| 'kimi' \| 'glm' \| 'qwen')[]` | 全部八个 | 要注册的 provider 路由子集。 |
| `glm.station` | `'bigmodel' \| 'zai'` | `'bigmodel'` | 为新登录选择国内或国际站。已保存账号的推理、模型目录和额度仍使用原站点。 |
| `codexClientVersion` | `string` | 自动查询（npm `@openai/codex` 最新稳定版，兜底 `0.153.4`） | 显式指定发送给 Codex `/models` 目录接口的 `client_version`。配置后优先使用该值并关闭自动 npm 查询；修改后需重启 DSH 生效。 |
| `codexRequestZstd` | `boolean` | `false` | 实验性选项，仅压缩不小于 16 KiB 的 Codex Responses HTTP POST 请求。运行时不支持、压缩失败或没有变小时发送原始 JSON；压缩请求收到 HTTP 415 时改用原始 JSON 重发一次。不压缩 WebSocket 帧，不改变登录、模型目录或 token 用量。 |
| `codexTransport` | `'sse' \| 'websocket' \| 'websocket-cached'` | `'sse'` | 实验性选项。`sse` 保持原有 HTTP 流式请求；`websocket` 复用连接但每轮发送完整输入；`websocket-cached` 在满足条件时只发送新增输入。 |
| `codexNativeCompact` | `boolean` | `false` | 实验性选项。仅当宿主把摘要请求路由到 Codex 时，先调用原生 Compact，再生成可跨模型使用的文本检查点。通常多一次请求，可能增加延迟和用量。 |
| `streamIdleTimeoutMs` | `number`（≥ `1`） | `300000`（5 分钟） | 单次流式读取等待期间允许的最长空闲时间（毫秒）。 |
| `claudePromptCacheTtl` | `'5m' \| '1h'` | `'5m'` | Claude 主对话的默认 Anthropic 提示缓存时长。可在 **设置 → 订阅 → Claude → 管理** 中免重启覆盖（保存于 `provider-settings.json`）。压缩（compaction）与会话标题请求固定保持 `5m`。 |
| `claudeDeferTools` | `string[]` | `[]` | 仅 Claude 生效。要以 `defer_loading: true` 发送的工具字面名称或带单个结尾 `*` 的前缀（例如 `mcp__*`，不支持正则表达式），并自动附带 Anthropic 服务端工具搜索工具（`tool_search_tool_regex_20251119`）。为空时请求体保持不变。 |

### Codex 传输选项

建议先单独试用 `websocket`，确认网络和代理支持长连接后，再按需改为 `websocket-cached`。改回 `sse` 即可关闭长连接。两个模式都保留 `store: false`，无需升级宿主 Pi AI。没有会话标识的请求、标题和摘要生成仍走 SSE；下述可选预压缩单独使用普通 JSON。

- 每个适配器最多保留 8 条连接，空闲 60 秒后关闭。按账号、会话和模型隔离；凭据或代理路由变化后不复用旧连接。握手失败或超过 5 秒、同一连接忙或没有空闲名额时，改发完整 SSE 请求。更短的流空闲超时和调用方取消优先。
- 空闲时间从最后一帧到达算起，不从调用方读完回复算起。设备唤醒后，即使清理定时器尚未运行，下一次 WebSocket 选路也会先清理过期的空闲连接和对应的增量记录，不打断正在读取的请求。握手完成时也会复查 5 秒时限。系统时间回拨至最后一帧之前时，放弃复用；保护窗口由单调时钟限制，避免回拨造成长时间保护。不会主动探测网络；短暂断网仍可能在发送后才被发现。
- 增量模式只在同一连接上使用上一轮成功响应的 `previous_response_id`。会话历史（含上一轮输出）、系统提示、工具和其他请求设置必须与上轮匹配，否则发送完整输入。增量记录在内存中只保存响应标识、前缀长度和摘要，不落盘。减少上传量不代表 token 用量一定减少。
- 若增量请求的首帧明确返回 `previous_response_not_found`，丢弃连接并改发一次完整 SSE 请求。发送后断流或已收到部分输出时，传输层不自动重发；账号池和宿主的重试策略仍独立生效。
- `STREAM_CLOSED` 表示调用发送后未确认完成。即使 `send()` 同步抛错或 `frames=0`，也不能判断服务端是否已处理请求。插件不会因此自动切换账号或改用 SSE 重发本次请求；宿主仍有独立的重试策略。手动重试前请核对文件或外部操作。`full` 指完整输入，不代表新连接。`1006` 是异常断开标志，不能单凭此码定位故障源。
- 若零帧断线时关闭码为 `1006`，或只收到套接字错误而无关闭码，同一账号、会话和模型接下来 **2 分钟内的所有普通请求**均走完整 SSE。其他首次发送后断流仅让 2 分钟内的下一次普通请求走一次完整 SSE。均不重发出错请求。若频繁断线，可将 `codexTransport` 临时改为 `sse`，不必关闭 Zstd 或原生压缩。
- 若 2 分钟内连续两次握手失败或发送后断流，保护期为 5 分钟。保护到期后由下一次实际请求尝试恢复 WebSocket，不主动发包；成功后恢复正常，到期后 2 分钟内的恢复尝试若再次握手失败或断流，则重新保护 5 分钟。最多保留 8 条内存记录；取消、登出和流空闲超时不计为连接故障，登出会清除对应记录。

### 失败与取消

Codex 对 HTTP、SSE 和 WebSocket 中明确的 429、502、503、504 使用一致的等待提示。429 优先采用订阅窗口重置时间；网关故障仅对相应账号下的模型设置冷却。Google AI Ultra 在尚未输出时对 502、503、504 最多重试两次，分别至少等待 2 秒和 4 秒；服务端要求等待超过 30 秒时，直接向上层报告等待时间，不在适配器中长时间阻塞。

取消后，插件不再交付已缓冲的工具参数和完成事件。已执行的工具不会因此回滚。账号池仅在尚未交付内容且错误允许切换时尝试其他成员。

### Codex 原生压缩与统计

`codexNativeCompact` 与长连接、Zstd 独立。由 DSH 决定何时压缩以及选择哪段历史；只有 `purpose: compaction` 且末尾是单条文本指令的请求才尝试预压缩。Codex V2 将末尾指令临时替换为 `compaction_trigger`，流式请求 `POST /responses`。收到 `response.completed` 并验证压缩项后，在同一账号、同一模型的 SSE 请求中使用压缩项和原指令。检查点仍是 DSH 的文本摘要，重启、分支或换模型不依赖加密项。该功能不会扩大模型窗口，也不保证省 token。

接口不支持、结果不兼容、解码后超过 8 MiB 或预压缩传输中断时，最多回退一次普通摘要，使用完整输入。此前预压缩仍可能消耗额度。摘要开始前若服务端明确拒绝压缩项（HTTP 400/422），同样允许一次回退。取消、空闲超时、凭据失败、限流或正式摘要传输中断时不回退。改回 `codexNativeCompact: false` 即可关闭，不影响既有摘要。

在 **设置 → 订阅 → Codex → Codex 运行诊断与用量统计** 展开查看，点击“刷新统计”读取最新快照。这里汇总本次插件加载以来所有 Codex 账号的推理和压缩请求，重载清零。查看或刷新诊断只读取内存，不查询上游额度、不消耗恢复机会，也不改变已有用量历史的存储策略。

- **传输快照**：配置模式不等于最近一次实际请求。并发时以最后发起的尝试为准，不是当前对话专属。即使配置 `websocket-cached`，摘要、标题或临时回退也可能走 SSE。连接复用并不保证增量发送：首次请求、前缀不匹配、没有新增输入、没有有效的上次响应时会发送完整历史。
- **为什么使用 SSE**：先区分上下文摘要、其他辅助任务、配置指定的 SSE 和无会话标识，再看 WebSocket 是否因繁忙、握手失败、上次响应标识被拒、单次绕过或临时保护而转用 SSE。每次 SSE 发送只记一个原因，重试沿用最初的原因。旧快照不能从次数反推断线。
- **为什么未使用 Zstd**：仅统计未压缩的 SSE。可能是未开启、运行环境不支持、请求体小于 16 KiB、压缩未变小、本地压缩失败，或在 HTTP 415、凭据刷新后使用原文。例如一次握手失败后发送压缩请求，收到 415 后改发原文：握手失败事件 1 条、原因是握手失败的 SSE 尝试 2 次、其中未压缩 1 次。
- **进行中**：包括全部已开始、未结束的发送，即使最近一次请求已经完成，也可能有其他请求正在进行。新版增量成功率只计算已结束的增量尝试，包含失败和取消；没有已结束的尝试时显示 `—`。不提供进行中计数的旧快照仍按全部增量尝试计算。
- **最近请求耗时**：从适配器发起单次发送开始，用单调时钟计时并取整到毫秒。首个输出指首段非空正文、推理、工具名或工具参数；首段正文只计回复文本。只调用工具时没有正文耗时，不用零补齐。发送至结束耗时包括读取流时的等待和消费端暂停，不含发送前的请求准备和 WebSocket 握手，也不是从点击发送到界面显示的总耗时。失败或取消的发送仍可在最近一次快照看到已记录的时间。
- **按传输方式查看耗时分布**：新建 WebSocket、复用 WebSocket、SSE、原生预压缩各取最近成功结束的 64 次尝试；原生预压缩只统计结束耗时。新建连接从创建到就绪或失败单独计时，成功和失败各取最近 64 次，不计复用和主动中止。每项只统计有读数的样本，`n` 可不同。按耗时升序取第 `ceil(n × p)` 项，P50 表示第 50 百分位，P95 表示第 95 百分位（至少 20 个样本）。例如 20 个样本的 P95 是第 19 项。不同任务的输入长度、输出量可能不同，请结合失败次数和样本量判断，不能据此断言某种传输一定更快。内存窗口随插件重载清空，旧版快照不展示此项。
- **最近异常与恢复记录**：只保留最近 12 条，最新在前。若出现提前断开，可核对关闭码、已读帧数、完整或增量输入、连接是否复用及是否收到输出。保护启动事件标明时长，不是实时倒计时。多个组合同时受保护时显示最早到期时间。事件不包含会话标识、账号、请求内容、令牌或原始错误消息；相邻记录不一定来自同一会话。
- **账号状态**：各订阅账号行展示可用的冷却、限流和凭据刷新信息。“刷新账号状态”只更新所选服务商的内存快照，不请求额度、不刷新令牌，也不会清除冷却。它不同于账号用量旁的刷新按钮。无记录不等于账号可用，也不代表额度充足。

- **原生压缩效果与回退原因**：只有实际进入原生预压缩的任务才计入流程，同一流程的鉴权刷新、重试和普通摘要回退不会重复计数。启动数 = 进行中 + 使用原生结果完成 + 回退后完成 + 已结束但未完成。完成要求出现非空白正文并正常停止，不代表摘要内容准确或宿主已保存。仅工具输出、空白正文、取消或断流不算完成。
- **回退原因**：决定改用完整输入时记一次，区分预压缩 HTTP 拒绝、发送失败、读取失败、无效或不完整结果，以及摘要请求拒绝压缩结果。回退次数不等于回退完成数；若改走普通摘要后断流，仍记一次回退，但流程计入未完成。限流等不允许回退的错误不计入回退原因。
- **摘要请求体对比**：仅对使用原生结果完成的流程，比较相同设置及摘要指令下，完整输入与实际压缩输入对应的 UTF-8 JSON 大小。缩减比例 = 1 − 压缩输入请求体累计字节数 ÷ 完整输入请求体累计字节数。比较在 Zstd 之前，不含预压缩请求、重试、协议开销或响应；不能推算总流量、Token 或费用。无符合条件的流程时不显示比例。只保存计数和字节总数，不保存原生压缩项或原文。
- 原生预压缩流只计入 Compact，不重复计入 SSE。有效原生压缩结果表示压缩项通过校验，不代表 DSH 已写入检查点；若后续摘要拒绝该压缩项，还会计入普通摘要回退。重试另计，增量请求是 WebSocket 的子集。未发消息的握手不计数；被拒绝、发送后取消和未正常结束的尝试计入失败。
- 全量基准是每次尝试在不做增量发送或 Zstd 压缩时的 JSON 字节数。实际请求体按交给传输层的负载计，不含请求头、协议帧或响应，不代表服务端确认收到的字节数。原生预压缩与摘要是两次独立的请求，不能用两列之差推算其节省量。
- 增量与 Zstd 分开统计。Zstd 缩减比例 = 1 − 压缩后字节总数 ÷ 对应原始字节总数，仅包含实际使用 Zstd 的尝试。被拒绝的压缩请求也计入；若回退，后续明文请求另计。负节省表示负载增大，以上都不是账单抵扣或端到端网络流量。
- 输入缓存命中占比 = 缓存读取 Token ÷ 含缓存的输入 Token；输出已包含推理，不再累加。只累计有效用量报告，无输入时比例显示 `—`。服务端未上报用量不代表未计费。

### 助手只读工具（开发版，rc.5 未包含）

宿主挂载工具服务且当前会话允许时，调用 `subscriptions_diagnostics`，参数 `{}`。若重名则尝试 `dsh_subscriptions_diagnostics`。无需页面、令牌或账号参数。返回值会进入调用方的工具上下文；这是插件全局汇总，不是本会话私有统计。没有定时采集、网络查询、额度刷新、凭据读取或清理冷却操作。

- `observedAtMs` 为读取时间。仅启用 Codex 时有 `codex`。`attempts`、`transport`、`sseReasons` 分别记录发送、传输和 SSE 原因；`incrementalSuccessPct` 排除在途增量，`incrementalPct` 和 `reusePct` 以 WebSocket 请求为分母。百分比为 0–100 量级，分母为零返回 `null`。`savedBytes` 是全量基准减实际负载，包含 `zstdSavedBytes`。只比较同一次加载中的累计值。
- `compaction` 区分启动、在途、原生完成、回退完成和未完成；`attempts.compactAccepted` 仅表示预压缩有效。`recoveryEvents` 自加载起累计提前关闭、握手失败、旧响应失效、忙碌、单次绕行、保护期间绕行、启动保护、保护后恢复，不受界面最近 12 条限制。它们不是失败请求数，也不代表全部断网事件。
- `providerHealth` 每个已启用服务商一行，仅统计已在内存中创建管理器的账号（`managed`），不枚举登录清单。`noSignal` 是没有刷新或冷却信号，不代表健康。冷却、限流、鉴权阻塞及最近刷新状态可能重叠，各类别按账号去重。不返回账号键、别名、会话、正文、原始错误或单个账号时间。重载后重新计数。

### `rateLimit` 配置项

| 配置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `rateLimit.wait` | `boolean` | `true` | 为 `true` 时，允许 `@deepseek-ai/dsh-llm-retry` 等待服务商披露的限流窗口重置（上限为 `maxWaitMs`）；为 `false` 时仅执行本地指数退避。 |
| `rateLimit.maxWaitMs` | `number`（`1` .. `2147483647`） | `21600000`（6 小时） | 单次等待限流窗口重置的上限（毫秒）。重置时间超过该上限时会立即失败并附带重置时刻。最大值受 Node 定时器上限（`2,147,483,647` ms）约束。 |

### `models.<provider>` 配置项

每个 provider（`codex`、`claude`、`grok`、`copilot`、`google-ai-ultra`、`kimi`、`glm`、`qwen`）均支持可选的手动 `ModelEntry` 数组。配置非空列表会覆盖在线目录。Google AI Ultra 使用固定目录，显式配置的列表会替换内置目录，省略时使用内置目录。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 上游 wire 模型 ID。 |
| `name` | `string` | 否 | 模型选择器中的显示名（默认使用 `id`）。 |
| `contextWindow` | `integer`（≥ `1`） | 否 | 总上下文窗口容量（token 数）。 |
| `maxTokens` | `integer`（≥ `1`） | 否 | 默认最大输出 token 数。 |
| `inputModalities` | `('text' \| 'image')[]` | 否 | 支持的输入模态列表。 |
| `wire` | `'chat-completions' \| 'responses'` | 否 | **仅 Copilot 生效。** 将手动配置的模型固定到 `/chat/completions` 或 `/responses`（固定为 `chat-completions` 也会关闭 tools+effort 自动改道至 `/responses`）。 |

### `googleAiUltra` 配置项

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `googleAiUltra.clientId` | 无 | 可选。经 Google 批准的桌面应用 OAuth 客户端 ID。 |
| `googleAiUltra.clientSecret` | 无 | 自定义客户端的配对密钥，在配置架构中标记为 secret。 |
| `googleAiUltra.baseURL` | `https://generativelanguage.googleapis.com/v1beta` | 自定义 Interactions API 基址，路径版本统一为 `v1beta`。远程地址使用 HTTPS。 |

Google AI Ultra 默认使用内置桌面应用 OAuth 客户端。插件按以下顺序选择凭据。

1. **设置 → 订阅 → Google AI Ultra → 编辑 OAuth 覆盖设置**，保存为 `oauthClientId` 和 `oauthClientSecret`。
2. 插件配置中的 `config.googleAiUltra.clientId` 和 `config.googleAiUltra.clientSecret`。
3. 环境变量 `GOOGLE_AI_ULTRA_CLIENT_ID` 和 `GOOGLE_AI_ULTRA_CLIENT_SECRET`。
4. 内置桌面应用 OAuth 客户端。

每个覆盖层只要填写了其中一项，就必须在同一层同时提供客户端 ID 和密钥。清除界面中的覆盖设置后，会使用下一层已配置的凭据或内置客户端。网页显示当前凭据来源，以及界面中保存的客户端 ID 和密钥是否已设置。

读取时会跳过旧版 `antigravity` 的认证、界面偏好、工具历史和用量记录。如果服务商列表显式配置了旧标识，请将它改为 `google-ai-ultra`。

### `pool` 配置项

| 配置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `pool.enabled` | `boolean` | `true` | 启用聊天账号池和 `image_generate` 自动调度，单账号也适用。 |
| `pool.cooldown` | `boolean` | `true` | 后续请求暂时跳过失败的成员。关闭后清空聊天和图片账号池的冷却记录，保留同一次请求内的故障切换。 |
| `pool.strategy` | `'priority' \| 'quota_aware' \| 'quota_normalized'` | `'quota_aware'` | 成员选择策略，详见[模型池、付费额度兜底与限流处理](./pool-and-rate-limits.zh.md)。 |
| `pool.switchMargin` | `number`（≥ `1`） | `2` | `quota_aware` / `quota_normalized` 的滞后切换倍率：挑战者得分必须严格超过粘性成员得分的该倍数才会接管。 |
| `pool.autoAccounts` | `boolean` | `true` | 自动将每个目录模型池化到该 provider 所有符合条件的已登录账号上（同时控制 `image_generate` 的自动账号调度）。 |
| `pool.autoFamilies` | `boolean` | *（已弃用）* | 仅未指定 `pool.autoAccounts` 时生效。若需兼容旧版，请显式设置 `pool.autoAccounts: false` 来关闭自动池。 |
| `pool.families` | `Record<string, PoolMemberRef[]>` | `{}` | 按目录模型 ID 显式指定同 provider 成员列表，替换该模型的自动账号池。每项包含 `{ provider, model, account? }`（省略 `account` 表示默认账号）。 |
| `pool.tiers` | `Record<string, PoolMemberRef[]>` | `{}` | 可选的额外模型选择器条目，支持异构（跨模型或跨 provider）回退列表，显示在首个成员所属 provider 分组下。 |

## 环境变量

| 变量名 | 适用范围 | 行为与优先级 |
| --- | --- | --- |
| `CLAUDE_CONFIG_DIR` | Claude 凭据导入 | 指定插件查找 Claude Code `.credentials.json` 的目录（默认 `~/.claude`）。在 macOS 上还会同时检查 Keychain 中的 Claude Code 凭据。 |
| `GOOGLE_AI_ULTRA_CLIENT_ID` | Google AI Ultra OAuth | 经 Google 批准的桌面应用 OAuth 客户端 ID。 |
| `GOOGLE_AI_ULTRA_CLIENT_SECRET` | Google AI Ultra OAuth | 与同一环境层客户端 ID 配对的密钥。 |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` | 宿主统一代理 | 当插件自带代理（`proxy.json`）关闭或命中绕过列表时，由 DSH 的全局 undici dispatcher 接管。注意：宿主环境变量会被子命令继承，而 `proxy.json` 中的代理凭据仅限本插件私有。 |

## 本地数据目录布局

插件的所有持久化数据均位于 `~/.dsh/plugins/subscriptions/`（通过 `@deepseek-ai/dsh-home-paths` 解析）。JSON 状态文件采用临时文件 + `rename` 的原子写入方式，敏感文件权限为 `0600`。

| 路径 | 权限 | 内容说明 | 是否可安全删除 / 重置 |
| --- | --- | --- | --- |
| `auth.json` | `0600` | 八个 provider 的 OAuth access/refresh token、过期时间、账号 key、默认账号与历史别名，也保存 GLM 套餐 Key、Qwen API Key 和可选的 Qwen 用量控制台凭据。首次读取若文件不存在，会自动迁移并删除更名前的 `~/.dsh/plugins/router/auth.json`。 | **包含登录凭据。** 删除将导致所有订阅账号退出登录。 |
| `kimi-device-id` | `0600` | Kimi 登录、续期和推理请求使用的持久设备 ID。 | 删除后会生成新 ID。 |
| `proxy.json` | `0600` | 可选的插件级 HTTP/HTTPS 代理地址、绕过列表以及可选的 Basic Auth 用户名/密码（密码永不回传给浏览器）。 | **可能包含代理密码。** 删除后会关闭插件代理并回退至宿主网络路由。 |
| `provider-settings.json` | `0600` | 界面中保存的 provider 设置：服务商与模型显示名、账号别名、账号池参与开关与 `poolModels` 白名单、独立账号模型入口、可见模型列表、Codex/Grok 上下文窗口覆盖、Codex 子代理默认速度、Claude `promptCacheTtl` 覆盖、`providers["google-ai-ultra"]` 下的 Google AI Ultra OAuth 凭据，以及按会话创建时间生效的 `toolHistory`。 | 删除会清空界面偏好和通过设置保存的 OAuth 客户端凭据。 |
| `pool-cooldown.json` | `0600` | 在订阅设置中保存的冷却开关，优先于 `pool.cooldown`。 | 删除并重启后恢复使用配置值。 |
| `model-defaults.json` | `0600` | 在 **编辑模型列表** 中为各 provider 模型保存的默认推理强度覆盖。 | 可安全删除；模型恢复为跟随服务商默认推理强度。 |
| `model-speeds.json` | `0600` | 按底层模型记住的 Codex 或 Claude 输入框上次速度选择（`standard` / `fast`）。 | 可安全删除；输入框速度重置为 `standard`。 |
| `models.json` | 默认 | 已发现模型目录（含默认与非默认账号）及其能力元数据（`reasoning`、`contextWindow` 等）的本地缓存。 | **纯缓存文件。** 可安全删除，下次目录发现时自动重建。 |
| `usage/` | 文件 `0600` | 按 provider 存放的聚合 token 计数、额度周期元数据（`meta.json`、`open.json`、`closed-YYYY.jsonl`、`pre-tracking.json`）及临时 `.lock` 锁文件。绝不存储提示词、凭据或逐请求日志，详见[用量统计、额度周期与缓存语义](./usage-tracking.zh.md)。 | 可安全删除（或在用量看板中点击 **清空历史**）；仅清除本地用量统计。 |
| `images/` | 默认 | `image_generate` 生成与编辑后保存的图片文件。 | 可按需清理；历史对话中引用已删除文件的图片将无法再加载。 |
| `videos/` | 默认 | `video_generate` 生成并保存的 MP4 视频文件。 | 可按需清理；历史对话中引用已删除文件的视频将无法再播放。 |
