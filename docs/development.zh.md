# 开发指南

[English](./development.md) · [文档目录](./README.zh.md)

**DSHM Plugin Subscriptions** 是本地构建的私有包（`private: true`），请勿按包名从 npm 安装。项目来源见[项目首页](../README.md)。

## 本地构建

使用 Node.js 24.22.3 或更新的 24.x 版本及 pnpm 10.26.2。在仓库根目录执行以下命令，不要在宿主配置目录中执行。DSHM 的端侧安装命令不能替代完整的 pnpm 工具链。

```sh
pnpm install --frozen-lockfile
pnpm build
```

`pnpm build` 先执行 TypeScript 编译，再生成浏览器入口 `lib/client.js`。发布包直接包含构建产物，不依赖安装时执行构建脚本。构建不会安装或启用插件。

## 宿主兼容性

- 项目依赖基线为 DSH `0.3.0-rc.1`、Cordis `4.2.0`、Schemastery `3.20.0` 和 React `19.3.1`。宿主支持范围以 [package.json](../package.json) 的 `peerDependencies` 为准。
- DSH 启动时允许匹配预发布版本，npm 默认排除未明确列出的预发布系列。支持新的预发布系列时，请同步更新各 DSH 依赖的版本范围。
- [cordis.patch.yml](../cordis.patch.yml) 将宿主插件挂载到 `llm-subscriptions` 配置行。`package.json` 的 `dsh.client` 声明浏览器所需模块；[客户端构建配置](../tsdown.config.ts) 的加载标识必须与包名一致。

## 加载和迁移

1. 确认构建目录包含 `lib/index.js`、`lib/client.js`、`package.json`、`cordis.patch.yml`、`icon.svg`、`locale/*.json` 和 `LICENSE`。清单与补丁中的包名均应为 `dshm-plugin-subscriptions`。
2. 上游和旧版使用 `dsh-plugin-subscriptions`。更名不会自动替换旧包。两个版本共用[订阅数据](./configuration-and-storage.zh.md)和配置行，**请先备份配置和旧包，再停用旧版，不要同时加载**。
3. 使用宿主支持的本地加载方式。若支持目录，请选择包含 `package.json` 的构建目录，不要选 `lib/`。若仅支持注册表包名，请在此停止。按提示重启后，确认只启用了新版且能打开 **设置 → 订阅**。需要回退时先停用新版。

## 源码导航

| 位置 | 职责 |
| --- | --- |
| [src/index.ts](../src/index.ts) | 插件入口、配置、RPC 与工具注册 |
| [src/auth/](../src/auth/) | 登录、凭据存储及刷新 |
| [src/providers/](../src/providers/) | 模型适配、账号池、健康状态及额度 |
| [src/translate/](../src/translate/) | 消息、工具调用和图片的协议转换 |
| [src/tools/](../src/tools/) | 搜索、媒体生成与诊断工具 |
| [src/usage/](../src/usage/) | 本地用量统计与看板数据 |
| [src/client/](../src/client/) | 订阅设置、速度菜单、额度徽章与用量看板 |
