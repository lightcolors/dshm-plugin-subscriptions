# Configuration and Local Storage

English | [中文](./configuration-and-storage.zh.md) · [Docs](./README.md) · [README](../README.md)

This reference covers the plugin YAML configuration schema, environment variables, and local storage. Here `~/.dsh` stands for the host's DSH home. Its location may differ on HarmonyOS. The package rename does not change the `plugins/subscriptions/` data directory.

For UI-managed account aliases, pool allowlists, and independent account model entries, see [Account and model management](./account-management.md). For pool scheduling and rate-limit behavior, see [Pool and rate limits](./pool-and-rate-limits.md).

## Plugin YAML Configuration

The example below describes the existing `llm-subscriptions` entry for `dshm-plugin-subscriptions`. Do not add a second entry when migrating from the old package. The `Config` schema in `src/index.ts` validates these fields. See [local builds and migration](./development.md) before switching versions.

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

### Top-Level Options

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `providers` | `('codex' \| 'claude' \| 'grok' \| 'copilot' \| 'google-ai-ultra' \| 'kimi' \| 'glm' \| 'qwen')[]` | All eight | Subset of provider routes to register. |
| `glm.station` | `'bigmodel' \| 'zai'` | `'bigmodel'` | Station for new GLM logins (China or international). Saved accounts keep their own station for inference, catalogs, and quota. |
| `codexClientVersion` | `string` | Auto (npm `@openai/codex` latest, fallback `0.153.4`) | Explicit `client_version` sent to the Codex `/models` catalog endpoint. When set, takes precedence and disables automatic npm lookup. Requires restarting DSH after change. |
| `codexRequestZstd` | `boolean` | `false` | Experimental. Compress Codex Responses HTTP POST bodies of at least 16 KiB only when supported and smaller. On compression failure use plain JSON; on HTTP 415 for a compressed request retry once with plain JSON. Does not compress WebSocket frames or change sign-in, the catalog or token usage. |
| `codexTransport` | `'sse' \| 'websocket' \| 'websocket-cached'` | `'sse'` | Experimental. `sse` keeps HTTP streaming; `websocket` reuses a connection but sends full input each turn; `websocket-cached` sends only new input when eligible. |
| `codexNativeCompact` | `boolean` | `false` | Experimental. Precompact Codex summary requests before producing a portable text checkpoint. Normally adds one request and may increase latency and usage. |
| `streamIdleTimeoutMs` | `number` (≥ `1`) | `300000` (5 min) | Maximum provider idle time in milliseconds while a single stream read is outstanding. |
| `claudePromptCacheTtl` | `'5m' \| '1h'` | `'5m'` | Default Anthropic prompt-cache lifetime for Claude main conversations. Can be overridden without restart in **Settings → Subscriptions → Claude → Manage** (`provider-settings.json`). Compaction and session-title requests stay on `5m`. |
| `claudeDeferTools` | `string[]` | `[]` | Claude only. Literal tool names or trailing-`*` prefixes (for example `mcp__*`; not regular expressions) sent with `defer_loading: true` alongside Anthropic's server-side tool search tool (`tool_search_tool_regex_20251119`). Empty leaves requests unchanged. |

### Codex transport options

Try `websocket` first to check network and proxy support, then opt into `websocket-cached` if needed. Set `sse` to disable persistent connections. Both modes keep `store: false` and require no host Pi AI upgrade. Requests without a session ID, titles and summary generation still use SSE. Optional precompaction uses a separate plain JSON request.

- Each adapter keeps up to eight connections and closes them after 60 seconds of inactivity. Connections are isolated by account, session and model, and are not reused across credential or proxy route changes. Failed handshakes, a five-second handshake timeout, a busy connection or an entirely busy pool fall back to full SSE requests. A shorter stream idle timeout or caller cancellation takes precedence.
- Idle time starts when the last frame arrives, not when the consumer finishes reading. After wake, WebSocket routing reaps expired idle sockets and their continuation records even if timers have not fired, without disrupting active readers. The five-second deadline is checked again after opening. A wall clock earlier than the last frame invalidates reuse. A monotonic clock bounds protection during clock rollback. There are no background probes; a brief outage may still go undetected until after sending.
- Only cached mode uses `previous_response_id` from the last successful response on that connection. The history (including the previous output), instructions, tools and other request settings must match; otherwise the full input is sent. The in-memory continuation record contains only a response ID, prefix length and digest, never written to disk. Smaller uploads do not guarantee lower token usage.
- If the first frame explicitly rejects a continuation with `previous_response_not_found`, the adapter drops the connection and switches once to full SSE. The transport does not replay a request on a disconnect after sending or after partial output. Account pool and host retry policies still apply independently.
- `STREAM_CLOSED` means completion was not confirmed after invoking send. Neither a synchronous `send()` exception nor `frames=0` proves the request was unprocessed. The plugin does not switch accounts or resend over SSE on this error. Host retry policies remain independent; verify external actions before retrying. `full` describes the input, not whether a socket was reused. Code `1006` indicates an abnormal closure, not its cause.
- After zero frames and either close code `1006` or a socket error without a close code, **all ordinary calls in the next two minutes** on that account, session and model use full SSE. Other first post-send disconnects switch just the next ordinary call within two minutes to full SSE. Neither path resends the failed request. For persistent disconnects, temporarily set `codexTransport` to `sse`; Zstd and native compaction can stay enabled.
- Two consecutive handshake failures or post-send disconnects within two minutes trigger five minutes of protection. After either protection interval the next real request tries WebSocket again, without background traffic. Success resets protection. A handshake failure or disconnect on a probe within two minutes of expiry starts another five-minute window. Up to eight records are kept in memory. Cancellation, logout and stream idle timeout do not count as connection failures. Logout clears the relevant records.

### Failures and cancellation

Codex handles explicit 429, 502, 503 and 504 retry hints consistently across HTTP, SSE and WebSocket. Subscription window resets take precedence on 429. Gateway cooldowns apply only to the affected account/model pair. Before output starts, Google AI Ultra retries 502, 503 and 504 at most twice, waiting at least two and four seconds respectively. Waits over 30 seconds are reported to the caller rather than blocking in the adapter.

Cancellation stops delivery of buffered tool arguments and completion events. It cannot undo tools already executed. The pool can switch members only for eligible failures before content is delivered.

### Codex native compaction and statistics

`codexNativeCompact` is independent of WebSocket and Zstd. DSH still chooses when and what to compact. Only `purpose: compaction` calls ending in one text directive are eligible. Codex V2 replaces that directive with a `compaction_trigger` item for a streaming `POST /responses`. After `response.completed`, the adapter sends the validated compaction item and the original directive on the same account and model over SSE. DSH retains its ordinary text checkpoint; resuming, branching and switching models do not require the opaque items. This does not extend the model window or guarantee token savings.

An unsupported trigger, incompatible result, decoded stream over 8 MiB or a transport failure during precompaction allows one ordinary summary using the full input. The preflight may already have incurred usage. An explicit HTTP 400/422 rejection of compacted input before streaming also permits one ordinary summary. No fallback on cancellation, watchdog timeout, credential failure, throttling, or a disconnect during the summary. Set `codexNativeCompact: false` to disable without affecting existing checkpoints.

Open **Settings → Subscriptions → Codex → Codex diagnostics and usage statistics** and choose **Refresh statistics** to read a new snapshot. Totals cover inference and compaction across Codex accounts since plugin load, resetting on reload. Reading diagnostics only accesses memory. It does not poll upstream quota, consume recovery attempts or change existing usage-history storage.

- **Transport snapshot:** the configured mode is not necessarily the last transport used. The most recently started attempt wins across concurrent sessions. Titles, summaries and fallbacks may use SSE even in `websocket-cached` mode. Reusing a socket does not guarantee an incremental payload: a missing or changed prefix, no new input or an unusable previous result requires full input.
- **Why SSE?** The panel distinguishes summaries, other auxiliary tasks, configured SSE and missing session IDs from busy sockets, failed handshakes, rejected response IDs, one-time bypasses and temporary protection. Each SSE send counts once, including retries under the original reason. SSE totals alone on older snapshots cannot establish a disconnect.
- **Why no Zstd?** This breakdown covers uncompressed SSE only: disabled or unavailable compression, payloads below 16 KiB, no size reduction, local compression errors, plain retries after HTTP 415 or sends after credential refresh. For example, a failed handshake followed by a compressed send and a plain retry after HTTP 415 counts as one handshake event, two SSE attempts attributed to that handshake and one uncompressed send.
- **In progress:** counts all outstanding attempts, even if the most recently started attempt has finished. Incremental success rates exclude pending attempts but include failed and cancelled sends in the denominator. With no finished attempts the rate is `—`. Older snapshots without pending counts still use all incremental attempts.
- **Last request latency:** monotonic milliseconds rounded from dispatch of a single attempt. First output means the first nonempty text, reasoning, tool name or argument delta observed by the adapter. First reply text excludes reasoning and tools; tool-only turns have no text sample, not zero. Duration includes waiting for the stream and downstream pauses, not prior request preparation or the WebSocket handshake. It is not click-to-render time. Failed or cancelled sends can still show observed milestones in the latest snapshot.
- **Latency by transport:** each of new WebSocket, reused WebSocket, SSE and native precompaction retains the last 64 successfully completed attempts. Precompaction only records duration. New socket creation to readiness or failure is measured separately, keeping the latest 64 successful and 64 failed handshakes, excluding reuse and deliberate aborts. Only observed values count toward each metric's `n`. Sort ascending and take rank `ceil(n × p)` for the 50th and 95th percentiles. P95 requires at least 20 samples (rank 19 of 20). Compare sample sizes and failure counts; different workloads and output lengths can skew comparisons. These in-memory windows reset on reload. Older snapshots omit this section.
- **Recent events:** up to 12, newest first. For early closes, check the close code if available, frames read, full or incremental input, socket reuse and partial output. Protection start events show the original duration, not a live countdown. The earliest active deadline is shown across routes. Events exclude session and account identifiers, request data, credentials and raw errors. Adjacent events need not belong to the same session.
- **Account status:** account rows show available cooldown, rate limit and credential refresh information. Unlike refreshing usage, **Refresh account status** only reads the selected provider's in-memory snapshot; it does not poll quota, refresh credentials or clear cooldowns. Missing records do not establish account availability or remaining quota.

- **Native compaction outcomes and fallbacks:** only tasks entering native preflight start a flow. Credential refresh, retries and fallback do not start another. Started = pending + completed with native input + completed after fallback + ended without a complete summary. Completion requires nonblank text and a normal stop, not proof of summary accuracy or a saved checkpoint. Tool-only, blank, cancelled and interrupted streams do not qualify.
- **Fallback reasons:** each decision to use full input counts once. Reasons distinguish HTTP preflight rejection, send failure, stream read failure, invalid or incomplete results and HTTP rejection of the summary with native input. A failed retry still counts as a fallback decision, but not a completed summary. Errors that disallow fallback, such as throttling, do not increment these counters.
- **Summary payloads:** only completed summaries using native input contribute. Compare UTF-8 JSON for full input versus actual compacted input with identical settings and summary directive. Reduction = 1 − total native-input bytes / total full-input bytes. This is before Zstd and excludes preflight, retries, protocol overhead and responses. It does not measure total traffic, tokens or cost. No percentage appears without eligible flows. Diagnostics retain counts and byte totals, not input or private compaction items.
- Native preflight streams count under Compact, not SSE. Valid results count validated native items, not committed DSH checkpoints. A valid result can still be rejected during the SSE summary and trigger a fallback. Retries count again; incremental attempts are a subset of WebSocket. Unsent handshakes do not count. Rejected, cancelled after dispatch and unfinished attempts count as failures.
- The baseline is the full JSON size for each attempt without delta transport or Zstd. Sent bytes measure payloads passed to the transport, not headers, frames, responses or confirmed delivery. Native precompaction and summarization count separately; the difference between the two byte totals does not measure native compaction savings.
- Incremental and Zstd savings are separate. Zstd reduction = 1 − total compressed bytes / corresponding uncompressed bytes, only for attempts actually using Zstd. Rejected compressed attempts count; plain retries count separately. Negative savings mean a larger payload, not a change in billing or a measurement of end-to-end traffic.
- Cached input share = cache-read tokens / total input tokens including cache reads. Output includes reasoning. Only valid reports count; no input displays `—`. Missing usage reports do not imply free requests.

### `rateLimit` Options

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `rateLimit.wait` | `boolean` | `true` | When `true`, routes allow `@deepseek-ai/dsh-llm-retry` to wait out a provider-disclosed rate-limit reset up to `maxWaitMs`. When `false`, only local exponential backoff applies. |
| `rateLimit.maxWaitMs` | `number` (`1` .. `2147483647`) | `21600000` (6 h) | Ceiling on a single rate-limit wait in milliseconds. Resets further out fail immediately with the reset time attached. Bounded by Node's maximum schedulable timer delay (`2,147,483,647` ms). |

### `models.<provider>` Options

Each provider (`codex`, `claude`, `grok`, `copilot`, `google-ai-ultra`, `kimi`, `glm`, `qwen`) accepts an optional array of manual `ModelEntry` items. A non-empty list overrides live catalog discovery. For Google AI Ultra, any explicit list replaces the fixed catalog, and omitting the list uses the built-ins.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Wire model identifier. |
| `name` | `string` | No | Picker display name (defaults to `id`). |
| `contextWindow` | `integer` (≥ `1`) | No | Total context window capacity in tokens. |
| `maxTokens` | `integer` (≥ `1`) | No | Default maximum output tokens. |
| `inputModalities` | `('text' \| 'image')[]` | No | Supported input modalities. |
| `wire` | `'chat-completions' \| 'responses'` | No | **Copilot only.** Pins a manual model to `/chat/completions` or `/responses` (pinning `chat-completions` also opts out of automatic tools+effort rerouting to `/responses`). |

### `googleAiUltra` options

| Key | Default | Description |
| --- | --- | --- |
| `googleAiUltra.clientId` | Unset | Optional Google-approved Desktop OAuth client ID. |
| `googleAiUltra.clientSecret` | Unset | Matching override secret, marked secret in the config schema. |
| `googleAiUltra.baseURL` | `https://generativelanguage.googleapis.com/v1beta` | Custom Interactions API base URL. The version segment is normalized to `v1beta`. Use HTTPS for remote origins. |

Google AI Ultra uses the built-in Desktop OAuth client by default. The plugin checks optional overrides in this order.

1. **Settings → Subscriptions → Google AI Ultra → Edit OAuth override**, saved as `oauthClientId` and `oauthClientSecret`.
2. Plugin config, using `config.googleAiUltra.clientId` and `config.googleAiUltra.clientSecret`.
3. Environment variables `GOOGLE_AI_ULTRA_CLIENT_ID` and `GOOGLE_AI_ULTRA_CLIENT_SECRET`.
4. The built-in Desktop OAuth client.

Each override layer that supplies either field must supply both in that layer. Clearing the Settings override selects the next configured layer or the built-in client. The browser receives the active source and, for the Settings override, the saved ID and whether a secret is saved.

The plugin skips legacy `antigravity` auth entries, provider preferences, tool history, and usage files. If your plugin configuration explicitly lists the former provider, replace that ID with `google-ai-ultra`.

### `pool` Options

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `pool.enabled` | `boolean` | `true` | Enables chat pooling and automatic `image_generate` scheduling, including for one account. |
| `pool.cooldown` | `boolean` | `true` | Temporarily skips failed members on later requests. Turning this off clears chat and image cooldown records and retains failover within a request. |
| `pool.strategy` | `'priority' \| 'quota_aware' \| 'quota_normalized'` | `'quota_aware'` | Member selection strategy. See [Pool and rate limits](./pool-and-rate-limits.md). |
| `pool.switchMargin` | `number` (≥ `1`) | `2` | Hysteresis multiplier for `quota_aware` / `quota_normalized`: a challenger must out-score the sticky member by more than this factor to take over. |
| `pool.autoAccounts` | `boolean` | `true` | Automatically pool every discovered catalog model across eligible accounts of that provider (also controls `image_generate` account scheduling). |
| `pool.autoFamilies` | `boolean` | *(deprecated)* | Used only if `pool.autoAccounts` is absent. Set `pool.autoAccounts: false` explicitly to disable automatic pooling on older releases too. |
| `pool.families` | `Record<string, PoolMemberRef[]>` | `{}` | Explicit same-provider member lists keyed by catalog model ID, replacing automatic pooling for those models. Each member has `{ provider, model, account? }` (omitting `account` uses the default account). |
| `pool.tiers` | `Record<string, PoolMemberRef[]>` | `{}` | Optional extra picker rows with heterogeneous (cross-model or cross-provider) fallback lists, displayed under the first member's provider. |

## Environment Variables

| Variable | Scope | Behavior & Precedence |
| --- | --- | --- |
| `CLAUDE_CONFIG_DIR` | Claude credential import | Directory where the plugin looks for Claude Code's `.credentials.json` file (defaults to `~/.claude`). On macOS, Keychain is also checked for Claude Code credentials. |
| `GOOGLE_AI_ULTRA_CLIENT_ID` | Google AI Ultra OAuth | Google-approved Desktop OAuth client ID. |
| `GOOGLE_AI_ULTRA_CLIENT_SECRET` | Google AI Ultra OAuth | Secret paired with the client ID in the same environment layer. |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` | Host-managed proxy | Handled by DSH's global undici dispatcher when the plugin's own proxy override (`proxy.json`) is disabled or bypassed. Note that host environment variables are inherited by child commands, whereas credentials in `proxy.json` remain private to this plugin. |

## Local Data Layout

All persistent plugin state lives under `~/.dsh/plugins/subscriptions/` (resolved via `@deepseek-ai/dsh-home-paths`). JSON state files are written atomically via temp file + `rename` with mode `0600` (where applicable).

| Path | Mode | Contents | Safe to delete / reset? |
| --- | --- | --- | --- |
| `auth.json` | `0600` | OAuth access/refresh tokens, expiry timestamps, account keys, default accounts, and legacy aliases for all eight providers. It also stores GLM plan keys, Qwen API keys, and optional Qwen console credentials for usage queries. On first read, if absent, automatically migrates and removes legacy `~/.dsh/plugins/router/auth.json`. | **Contains credentials.** Deleting logs out every subscription account. |
| `kimi-device-id` | `0600` | Stable device ID used by Kimi login, token refresh, and inference. | A new ID is generated after deletion. |
| `proxy.json` | `0600` | Optional plugin-scoped HTTP/HTTPS proxy URL, bypass list, and optional basic-auth username/password (the password is never returned to the browser). | **May contain proxy password.** Deleting disables the plugin proxy override and falls back to host routing. |
| `provider-settings.json` | `0600` | UI-managed provider settings: provider/model display names, account aliases, pool participation and `poolModels` allowlists, independent account entries, visible model lists, Codex/Grok context window overrides, Codex subagent speed defaults, Claude `promptCacheTtl` override, Google AI Ultra OAuth credentials under `providers["google-ai-ultra"]`, and creation-time `toolHistory`. | Deleting removes saved UI preferences and the OAuth client configured in Settings. |
| `pool-cooldown.json` | `0600` | Cooldown preference saved in Subscriptions settings. Overrides `pool.cooldown`. | Remove and restart to use the configured value again. |
| `model-defaults.json` | `0600` | Per-provider, per-model default reasoning effort overrides saved from **Edit model list**. | Safe to delete; models revert to following provider defaults. |
| `model-speeds.json` | `0600` | Last remembered Codex or Claude composer Speed choice (`standard` / `fast`) per underlying model. | Safe to delete; composer speed resets to `standard`. |
| `models.json` | default | Cached discovered model catalogs (default and non-default accounts) with capability metadata (`reasoning`, `contextWindow`, etc.). | **Cache only.** Safe to delete; repopulated on the next catalog discovery. |
| `usage/` | `0600` files | Per-provider aggregate token counts, quota cycle metadata (`meta.json`, `open.json`, `closed-YYYY.jsonl`, `pre-tracking.json`), and transient `.lock` files. Never stores prompts, credentials, or per-request logs. See [Usage tracking](./usage-tracking.md). | Safe to delete (or clear via **Clear history** in the Usage Dashboard); removes only local usage statistics. |
| `images/` | default | Generated and edited images saved by `image_generate`. | Safe to prune; older conversation references to deleted files will no longer load. |
| `videos/` | default | Generated MP4 clips saved by `video_generate`. | Safe to prune; older conversation clips referencing deleted files will no longer play. |
