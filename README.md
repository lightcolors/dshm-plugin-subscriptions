# DSHM 订阅插件 · HarmonyOS

在鸿蒙版 DSHM 里登录已有订阅，从会话底栏选择模型，查看账号额度和用量。一个会话里切换模型时，插件会把工具调用、结果和图片转换成目标服务商需要的格式。

本项目 **fork 自 [V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions)**，基于 [95526aa](https://github.com/V1ki/dsh-plugin-subscriptions/commit/95526aa2afbd5741ac4b1db89c054d8e71511b1c)。现在由 [lightcolors](https://github.com/lightcolors/dshm-plugin-subscriptions) 独立维护，后续以 HarmonyOS 为主要开发和验证平台。


## 第一次使用

本仓库是插件源码，不是 DSHM 应用安装包。鸿蒙版仍使用包名 `dsh-plugin-subscriptions`。**仅凭包名从 npm 安装，拿到的可能是原项目版本。** 请先确认构建来源，不要在同一个 DSHM 配置中同时加载两个版本。

插件启用后：

1. 打开 **设置 → 订阅**，选择服务商，按提示登录或填写密钥。
2. 在 **编辑模型列表** 中勾选要用的模型，保存后回到会话，点击输入框底部的模型名进行切换。
3. 点击底栏的额度数字，查看各账号的额度和重置时间。要看一段时间内的用量，打开 **订阅 → 用量**。

支持 ChatGPT（Codex）、Claude、Grok、GitHub Copilot、Google AI Ultra、Kimi Code、GLM Coding Plan 和千问 AI 平台。可用模型、速度档位和工具取决于账号权益与服务商返回的目录。

## 鸿蒙版重点改动

| 使用场景 | 插件的处理方式 |
| --- | --- |
| 调整 Codex 速度 | 点击模型名 → **速度**，或输入 `/fast`。空心、实心、双闪电分别表示标准、快速、极速。极速消耗更高，只在当前会话生效。 |


## 开发与验证


在具备 Node.js 和完整 pnpm 工具链的开发环境中：

```sh
pnpm install --frozen-lockfile
pnpm build
```


## English

**DSHM Subscriptions** is an independently maintained HarmonyOS fork of [V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions). Sign in under **Settings → Subscriptions**, then choose a model in the composer. For supported Codex models, use **Model → Speed** or `/fast`. Ultrafast uses more quota and applies only to this session.

This fork keeps the upstream package name. Check the build source and load only one copy. Local validation focuses on HarmonyOS PC. See the [English reference](docs/README.md) for provider and account settings.

## 许可与致谢

感谢 V1ki 和原项目贡献者。代码采用 [MIT 许可证](LICENSE)，保留原作者的版权与许可声明。
