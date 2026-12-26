# DSHM Plugin Subscriptions

在 DSHM 里登录已有订阅，从会话底栏选择模型，查看账号额度和用量。一个会话里切换模型时，插件会把工具调用、结果和图片转换成目标服务商需要的格式。

本项目 **fork 自 [V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions)**，基于 [95526aa](https://github.com/V1ki/dsh-plugin-subscriptions/commit/95526aa2afbd5741ac4b1db89c054d8e71511b1c)。现在由 [lightcolors](https://github.com/lightcolors/dshm-plugin-subscriptions) 独立维护，后续以 HarmonyOS 为主要开发和验证平台。

[使用指南](README.zh.md) · [技术文档](docs/README.zh.md) · [English](#english)

## 第一次使用

`dshm-plugin-subscriptions` 是供本地构建的私有插件包，不是 DSHM 应用安装包。请按[开发指南](docs/development.zh.md)构建，并确认宿主支持加载本地插件。不要从 npm 按包名安装。

**旧版迁移：** 上游和早期鸿蒙候选版使用 `dsh-plugin-subscriptions`。新包不会按旧包名自动升级。切换前请备份配置和旧包，先停用旧版，再启用新版。两个版本共用订阅数据，不能同时加载。

插件启用后：

1. 打开 **设置 → 订阅**，选择服务商，按提示登录或填写密钥。
2. 在 **编辑模型列表** 中勾选要用的模型，保存后回到会话，点击输入框底部的模型名进行切换。
3. 点击底栏的额度数字，查看各账号的额度和重置时间。要看一段时间内的用量，打开 **订阅 → 用量**。

支持 ChatGPT（Codex）、Claude、Grok、GitHub Copilot、Google AI Ultra、Kimi Code、GLM Coding Plan 和千问 AI 平台。可用模型、速度档位和工具取决于账号权益与服务商返回的目录。

## 主要功能

| 使用场景 | 插件的处理方式 |
| --- | --- |
| 调整 Codex 速度 | 点击模型名 → **速度**，或输入 `/fast`。空心、实心、双闪电分别表示标准、快速、极速。极速消耗更高，只在当前会话生效。 |
| 长对话与多会话并发 | 校验历史前缀后再增量续接；多个长会话同时续接时，分批处理历史，让其他请求有机会先显示输出。 |
| 切换模型后继续处理图片 | 工具调用标识变化时，同步更新工具结果与图片说明，避免把图片关联到错误的调用。 |
| 断流或回复慢 | 区分握手、首个响应事件、首次有效输出和首段正文。发送结果不确定时，先核对操作是否已执行，再决定是否重试。 |

**切换服务商前请留意历史内容。** 如果不希望新服务商收到此前的上下文，请新建会话，只复制允许共享的内容。插件无法控制宿主内置 DeepSeek 路由的出站请求。详见[服务商参考](docs/providers.zh.md)。

## 本地构建

请在具备 Node.js 和完整 pnpm 工具链的开发环境中，从仓库根目录执行以下命令。DSHM 端侧用于安装插件的 pnpm 包装命令不能替代完整工具链。

```sh
pnpm install --frozen-lockfile
pnpm build
```

构建不会自动替换正在运行的插件。反馈问题时请提供设备、宿主和插件版本、复现步骤及脱敏后的错误，不要附带凭据或完整会话。

## English

**DSHM Plugin Subscriptions** is an independently maintained fork of [V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions). The private package `dshm-plugin-subscriptions` is for [local builds](docs/development.md), not installation by name from npm.

**Migrating from the upstream plugin or an earlier HarmonyOS build?** The new package does not automatically replace `dsh-plugin-subscriptions`. Back up the old build and configuration, then disable the old plugin before enabling the new one. Both use the same subscription data. Do not load them together.

Once enabled, sign in under **Settings → Subscriptions**, then choose a model in the composer. For supported Codex models, use **Model → Speed** or `/fast`. Ultrafast uses more quota and applies only to this session. See the [English reference](docs/README.md) for provider and account settings.

## 许可与致谢

感谢 V1ki 和原项目贡献者。代码采用 [MIT 许可证](LICENSE)，保留原作者的版权与许可声明。
