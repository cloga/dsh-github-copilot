# GitHub Copilot for DSH

[![CI](https://github.com/cloga/dsh-github-copilot/actions/workflows/ci.yml/badge.svg)](https://github.com/cloga/dsh-github-copilot/actions/workflows/ci.yml)
[插件发布 v0.9.0-alpha.1](https://github.com/cloga/dsh-github-copilot/releases/tag/v0.9.0-alpha.1)
[![License](https://img.shields.io/github/license/cloga/dsh-github-copilot)](./LICENSE)

[English](./README.md) | **简体中文**

`dsh-github-copilot` 是面向 DeepSeek Harness（DSH `0.3.0-rc.5`）的 GitHub Copilot 插件，展示名为 GitHub Copilot for DSH。
基于 DSH 已发布的公开 API 直接挂载到原生 `github-copilot` provider——无需修改 Core、无需外部网关、不增加第二个模型分组。

## 主要功能

- **账号登录与多账号切换**：支持 GitHub.com 与 GitHub Enterprise Cloud（`tenant.ghe.com`），可在**设置 → 模型 → GitHub Copilot → Manage** 中保存并切换当前 profile 生效的 Copilot 账号。
- **账号模型发现与一键同步**：自动发现当前账号可用模型、支持排除不需要的模型，并通过 **Sync models**（含已验证能力同步与 HTTP 413 载荷死锁恢复）预览并原子同步到原生 `github-copilot` 模型列表。
- **单分组多协议兼容与请求头补齐**：自动为仅含 ID 的同步模型补齐缺失的 Copilot IDE 请求头，并在唯一 `github-copilot` 分组下按真实协议分派跨协议模型（如在 `openai-responses` 路由下同时运行走 `openai-completions` 的 `gemini-4-neon` 或走 `anthropic-messages` 的 Claude）。
- **Copilot Credits 与轮次归属**：在聊天窗口独立展示 Copilot 账号额度（**Credits**，与 DSH 原生 token **Usage** 分离）及覆盖原生、协议桥接、多步切模与 OAuth 续期场景的单轮 `Account` 归属。
- **托管搜索（`github-copilot-hosted`）**：在原生 **Web** 设置中可选启用 Copilot 托管搜索，并在 **Models → GitHub Copilot → Manage → Copilot search model** 中选择搜索模型。
- **原生子代理与 Auto Review**：支持原生子代理选择并实际调用账号可用的 Copilot 模型（父子代理关系、继承与调度遵循 DSH 原生行为）；满足资格条件的原生 Auto Review Responses 请求自动省略不支持的 `temperature`，不影响普通对话。

## 快速开始

请使用精确宿主选择器返回的安装包，以及同一 Release 的 `SHA256SUMS`。
若新版尚在发布、选择器返回上一版，请使用上一版。以下命令仅适用于选择器返回 `0.9.0-alpha.1` 的情况。

1. 核对版本映射（`node scripts/select-core-release.mjs 0.3.0-rc.5`）并下载校验适配 DSH `0.3.0-rc.5` 的自包含发布包（零外部运行时 `dependencies`：通过 `@deepseek-ai/dsh-llm-pi-ai` 复用宿主 `@earendil-works/pi-ai@1.9.0`，并将 `zod`/`undici` 打包进插件并附 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)）：

```sh
curl -fLO https://github.com/cloga/dsh-github-copilot/releases/download/v0.9.0-alpha.1/dsh-github-copilot-0.9.0-alpha.1.tgz
curl -fLO https://github.com/cloga/dsh-github-copilot/releases/download/v0.9.0-alpha.1/SHA256SUMS
sha256sum --check SHA256SUMS
```

2. 安装到目标 profile（Desktop 原生包管理器及内置 CLI 与独立 profile 维护不同，见 [Desktop CLI](./docs/npm-distribution.md#desktop-bundled-cli-on-official-rc2) 与 [独立 profile 维护](./docs/npm-distribution.md#controlled-offline-cli-maintenance-for-standalone-profiles)）：

```sh
dsh plugin --profile web add https://github.com/cloga/dsh-github-copilot/releases/download/v0.9.0-alpha.1/dsh-github-copilot-0.9.0-alpha.1.tgz
```

3. 打开**设置 → 模型**，配置原生 **GitHub Copilot** 并登录，点击 **Manage → Model preferences → Sync models** 同步模型，即可在对话和原生子代理中直接使用。

## 说明与文档

从 `0.5.0-alpha.1` 起，新版使用单调递增的 SemVer，不再附加 DSH 后缀。`alpha` 是共享预发布通道，`dsh-0.3.0-rc.5` 则选择该宿主的专用通道。安装前请核对解析出的版本的 `engines.dsh`；`latest` 仅用于稳定版。不同宿主可采用 `0.5.x`、`0.6.x`、`0.7.x`、`0.8.x`、`0.9.x` 等独立 minor 轨，但发布不会倒退任何 dist-tag。详见[分发与安装](./docs/npm-distribution.md)。

- **范围与卸载说明**：DSH 负责 Auto、工具、历史和 Usage；HydraFusion 不在范围内。卸载仅移除插件 UI、请求头／协议桥接钩子和 `github-copilot-hosted` 搜索，不会删除原生 OAuth 登录、设置或对话历史。卸载前请先将 Web 搜索切离 `github-copilot-hosted`；留在单协议原生路由下的异协议或仅含 ID 模型在卸载后可能需要重新同步。安装不会自动运行旧 Web 配置预检（可手动运行只读 `scripts/check-search-composition.mjs` 检查）。
- **托管路由工具 schema**：`github-copilot-preview` 路由会从发出的工具 schema 中移除 `uniqueItems`，避免 Responses 拒绝请求；不修改已注册的 schema，也不影响其他路由。
- **详细文档**：[账号接入](./docs/copilot-accounts.md) · [模型兼容](./docs/model-compatibility-acceptance.md) · [额度与用量](./docs/copilot-usage.md) · [自动审核兼容](./docs/auto-review-sampling.md) · [分发与安装](./docs/npm-distribution.md) · [贡献指南](./CONTRIBUTING.md) · [Agent 指南](./AGENTS.md)
- **开发规范**：严格遵循 plugin-only 边界；提交需附带准确标记实际辅助工具的 `Assisted-by` trailer。
