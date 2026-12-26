# Development

[中文](./development.zh.md) · [Documentation](./README.md)

**DSHM Plugin Subscriptions** is a private package (`private: true`). Build it from this repository rather than installing by name from npm. See the [project overview](../README.md#english) for its origin.

## Local build

Use Node.js 24.22.3 or later in the 24.x line and pnpm 10.26.2. Run these commands at the repository root, not in a host profile directory. The DSHM on-device installer wrapper is not a general-purpose pnpm CLI.

```sh
pnpm install --frozen-lockfile
pnpm build
```

`pnpm build` compiles TypeScript and then creates the browser entry at `lib/client.js`. Release packages ship these prebuilt outputs and do not rely on install-time build scripts. Building does not install or activate the plugin.

## Host compatibility

- The development baseline is DSH `0.3.0-rc.1`, Cordis `4.2.0`, Schemastery `3.20.0` and React `19.3.1`. See `peerDependencies` in [package.json](../package.json) for the supported host ranges.
- DSH includes prereleases when matching versions. npm excludes prerelease lines by default unless explicitly included. Update all DSH peer ranges together when adding a prerelease line.
- [cordis.patch.yml](../cordis.patch.yml) mounts the host plugin under `llm-subscriptions`. The `dsh.client` entry in `package.json` declares browser module dependencies. The loader ID in the [client build configuration](../tsdown.config.ts) must match the package name.

## Loading and migration

1. Check that the package contains `lib/index.js`, `lib/client.js`, `package.json`, `cordis.patch.yml`, `icon.svg`, `locale/*.json`, and `LICENSE`. The manifest and patch must both name `dshm-plugin-subscriptions`.
2. The upstream plugin and earlier builds used `dsh-plugin-subscriptions`. The new package does not automatically replace the old one. Both share the same configuration row and [subscription data](./configuration-and-storage.md). **Back up the old build and configuration, then disable it before loading the new one.**
3. Use a host that supports local bundles. If it accepts a directory, select the built package root containing `package.json`, not `lib/`. If only registry names are supported, stop here. Follow any restart prompt, then confirm that only the new version is enabled and that **Settings → Subscriptions** opens. To roll back, disable the new version first.

## Source map

| Location | Purpose |
| --- | --- |
| [src/index.ts](../src/index.ts) | Plugin entry, configuration, RPC and tool registration |
| [src/auth/](../src/auth/) | Sign-in, credential storage and refresh |
| [src/providers/](../src/providers/) | Model adapters, account pools, health and quota |
| [src/translate/](../src/translate/) | Message, tool and image conversion |
| [src/tools/](../src/tools/) | Search, media generation and diagnostics |
| [src/usage/](../src/usage/) | Local usage tracking and dashboard data |
| [src/client/](../src/client/) | Settings, speed controls, quota badge and usage dashboard |
