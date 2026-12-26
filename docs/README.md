# Documentation

[中文](./README.zh.md) · [Main README](../README.md)

Reference guides for **DSHM Plugin Subscriptions**. See the [project overview](../README.md#english) for migration precautions.

- [Account and model management](./account-management.md) — display names, account aliases, automatic pool participation, model allowlists, independent account entries, Claude prompt cache lifetime, and Google AI Ultra sign-in.
- [Configuration and storage](./configuration-and-storage.md) — full YAML config schema, environment variables, and `~/.dsh/plugins/subscriptions/` local file layout.
- [Providers](./providers.md) — authentication, endpoints, catalog discovery, protocol details, and advanced options for each route.
- [Pool and rate limits](./pool-and-rate-limits.md) — account pool scheduling strategies, failure classification, cooldowns, 429 retry policies, and Codex reset-card guardrails.
- [Usage tracking](./usage-tracking.md) — Usage Dashboard storage, quota window lifecycle, multi-process durability, and status-bar badge caching.
- [Image account scheduling](./image-account-pool.md) — `ImageAccountPool` failover, affinity, cooldowns, and retry boundaries for `image_generate`.
- [Development](./development.md) — DSH host compatibility, local builds, migration, and repository layout.
- [`images/`](./images/) — UI screenshots listed in [`screenshots.json`](../screenshots.json).
