# dsh-github-copilot

[![CI](https://github.com/cloga/dsh-github-copilot/actions/workflows/ci.yml/badge.svg)](https://github.com/cloga/dsh-github-copilot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/cloga/dsh-github-copilot)](https://github.com/cloga/dsh-github-copilot/releases)
[![License](https://img.shields.io/github/license/cloga/dsh-github-copilot)](./LICENSE)

[English](./README.md) | **简体中文**

面向 DeepSeek Harness（DSH `0.2.2-rc.5`）的纯插件（plugin-only）GitHub Copilot 增强。
基于 DSH 已发布的公开 API 直接挂载到原生 `github-copilot` provider——无需修改 Core、无需外部网关、不增加第二个模型分组。

## 主要功能

- **账号登录与多账号切换**：支持 GitHub.com 与 GitHub Enterprise Cloud（`tenant.ghe.com`），可在**设置 → 模型 → GitHub Copilot → Manage** 中保存并切换当前 profile 生效的 Copilot 账号。
- **账号模型发现与一键同步**：自动发现当前账号可用模型、支持排除不需要的模型，并通过 **Sync models**（含已验证能力同步与 HTTP 413 载荷死锁恢复）预览并原子同步到原生 `github-copilot` 模型列表。
- **单分组多协议兼容与请求头补齐**：自动为仅含 ID 的同步模型补齐缺失的 Copilot IDE 请求头，并在唯一 `github-copilot` 分组下按真实协议分派跨协议模型（如在 `openai-responses` 路由下同时运行走 `openai-completions` 的 `gemini-4-neon` 或走 `anthropic-messages` 的 Claude）。
- **Copilot Credits 与轮次归属**：在聊天窗口独立展示 Copilot 账号额度（**Credits**，与 DSH 原生 token 用量分离）及单轮 `Account` 归属。
- **托管搜索（`github-copilot-hosted`）**：在原生 **Web** 设置中可选启用 Copilot 托管搜索，并在 **Models → GitHub Copilot → Manage → Copilot search model** 中选择搜索模型。
- **Auto Review 兼容**：在满足资格条件的原生 Auto Review Responses 请求中自动省略不支持的 `temperature` 参数，不影响普通对话与审核结论。

## 快速开始

1. 下载并校验适配 DSH `0.2.2-rc.5` 的发布包：

```sh
curl -fLO https://github.com/cloga/dsh-github-copilot/releases/download/v0.1.0-alpha.9.dsh.0.2.2.rc.5/dsh-github-copilot-0.1.0-alpha.9.dsh.0.2.2.rc.5.tgz
curl -fLO https://github.com/cloga/dsh-github-copilot/releases/download/v0.1.0-alpha.9.dsh.0.2.2.rc.5/SHA256SUMS
sha256sum --check SHA256SUMS
```

2. 安装到目标 profile（使用 Desktop 内置 `dsh.cmd` 时将 `web` 改为 `desktop`）：

```sh
dsh plugin --profile web add https://github.com/cloga/dsh-github-copilot/releases/download/v0.1.0-alpha.9.dsh.0.2.2.rc.5/dsh-github-copilot-0.1.0-alpha.9.dsh.0.2.2.rc.5.tgz
```

3. 打开**设置 → 模型**，配置原生 **GitHub Copilot** 并登录，点击 **Manage → Model preferences → Sync models** 同步模型，即可在对话和原生子代理中直接使用。

## 说明与文档

- **卸载与预检说明**：卸载仅移除插件 UI、请求头／协议桥接钩子和 `github-copilot-hosted` 搜索，不会删除原生 OAuth 登录、设置或对话历史。卸载前请先将 Web 搜索切离 `github-copilot-hosted`；留在单协议原生路由下的异协议或仅含 ID 模型在卸载后可能需要重新同步。安装不会自动运行旧 Web 配置预检（可手动运行只读 `scripts/check-search-composition.mjs` 检查）。
- **详细文档**：[账号接入](./docs/copilot-accounts.md) · [模型兼容](./docs/model-compatibility-acceptance.md) · [额度与用量](./docs/copilot-usage.md) · [自动审核兼容](./docs/auto-review-sampling.md) · [分发与安装](./docs/npm-distribution.md) · [贡献指南](./CONTRIBUTING.md) · [Agent 指南](./AGENTS.md)
- **开发规范**：严格遵循 plugin-only 边界；提交需附带准确标记实际辅助工具的 `Assisted-by` trailer。
