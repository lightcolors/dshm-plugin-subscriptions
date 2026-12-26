# 开发指南

[English](./development.md) · [文档目录](./README.zh.md)


## DSH 宿主兼容性与 Peer 依赖范围策略

- 开发使用 DSH `0.3.0-rc.1`、Cordis `4.2.0`、Schemastery `3.20.0` 和 React `19.3.1`。使用 Node `24.22.3` 或更高的 24.x 版本和 `pnpm@10.26.2`。
- 插件保留 DSH `0.2.0-rc.2` 的最低版本要求。五个 DSH 包共用以下 peer 依赖范围。
  ```
  >=0.2.0-rc.2 || >=0.2.1-0 || >=0.2.2-0 || >=0.2.3-0 || >=0.3.0-0
  ```
- **宿主挂载元数据**：`package.json` 通过 `dsh.bundle.patch` 指向 `cordis.patch.yml`（实现 Node 端自激活），并通过 `dsh.client`（`platform: "web"`）声明注入 `@deepseek-ai/dsh-client-ui-renderer`、`@deepseek-ai/dsh-client-ui-settings` 与 `@deepseek-ai/dsh-client-locale`。

## 构建

请在具备完整 Node.js 和 pnpm 工具链的环境中，从仓库根目录执行下列命令。DSHM 端侧的插件安装包装命令不能替代完整的 pnpm。不要在宿主的配置目录中执行这些命令。

```sh
pnpm install --frozen-lockfile  # 按锁文件安装项目依赖
pnpm build                      # 从源码重新生成 lib/
```
