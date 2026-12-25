# GitHub Copilot for DSH

[![CI](https://github.com/cloga/dsh-github-copilot/actions/workflows/ci.yml/badge.svg)](https://github.com/cloga/dsh-github-copilot/actions/workflows/ci.yml)
[Plugin release v0.9.0-alpha.1](https://github.com/cloga/dsh-github-copilot/releases/tag/v0.9.0-alpha.1)
[![License](https://img.shields.io/github/license/cloga/dsh-github-copilot)](./LICENSE)

**English** | [简体中文](./README.zh.md)

The `dsh-github-copilot` npm package adds GitHub Copilot to DeepSeek Harness (DSH `0.3.0-rc.5`).
It attaches directly to DSH's native `github-copilot` provider via published public APIs—no Core patches, external gateway, or second model provider.

## Key Features

- **Account & Multi-Account Switching**: Sign in with GitHub.com or GitHub Enterprise Cloud (`tenant.ghe.com`), save multiple Copilot accounts, and switch the active profile-wide account under **Settings → Models → GitHub Copilot → Manage**.
- **Account Model Discovery & Sync**: Discover account-available models, exclude unwanted IDs, and explicitly **Sync models** (with verified capabilities and HTTP 413 payload-guard recovery) into the native `github-copilot` model list via preview and Settings CAS readback.
- **Single-Provider Mixed-Protocol & IDE Headers**: Automatically supplies missing Copilot IDE headers for synced ID-only models and dispatches mixed-protocol models (such as `gemini-4-neon` on `openai-completions` or Claude on `anthropic-messages`) alongside `openai-responses` models under the single `github-copilot` provider.
- **Copilot Credits & Turn Attribution**: Displays Copilot account quota (**Credits**) separately from DSH native token **Usage**, alongside per-turn `Account` attribution across native, protocol-bridged, multi-step, and OAuth-refreshed Copilot turns.
- **Hosted Web Search (`github-copilot-hosted`)**: Optional Copilot-hosted search backend selectable in native **Web** settings, with model selection under **Models → GitHub Copilot → Manage → Copilot search model**.
- **Native Subagents & Auto Review**: Native subagents selecting and actually invoking account-available Copilot models are supported (Parent/child relationships, inheritance, and scheduling follow native DSH); Auto Review omits unsupported `temperature` on qualified Responses requests without altering ordinary Chat.

## Quick Start

Use the exact-host selector's returned archive and the `SHA256SUMS` from that
same release. If it selects the previous version while publication is pending,
use that release instead. The commands below apply when it selects `0.9.0-alpha.1`.

1. Check release mapping (`node scripts/select-core-release.mjs 0.3.0-rc.5`) and download the verified self-contained archive for DSH `0.3.0-rc.5` (zero external runtime `dependencies`; reuses host `@earendil-works/pi-ai@1.9.0` via `@deepseek-ai/dsh-llm-pi-ai` and bundles `zod`/`undici` with notices in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)):

```sh
curl -fLO https://github.com/cloga/dsh-github-copilot/releases/download/v0.9.0-alpha.1/dsh-github-copilot-0.9.0-alpha.1.tgz
curl -fLO https://github.com/cloga/dsh-github-copilot/releases/download/v0.9.0-alpha.1/SHA256SUMS
sha256sum --check SHA256SUMS
```

2. Install into your target profile (Desktop's native package manager and bundled CLI differ from standalone profiles; see [Desktop CLI](./docs/npm-distribution.md#desktop-bundled-cli-on-official-rc2) and [standalone maintenance](./docs/npm-distribution.md#controlled-offline-cli-maintenance-for-standalone-profiles)):

```sh
dsh plugin --profile web add https://github.com/cloga/dsh-github-copilot/releases/download/v0.9.0-alpha.1/dsh-github-copilot-0.9.0-alpha.1.tgz
```

3. Open **Settings → Models**, configure native **GitHub Copilot**, sign in, run **Manage → Model preferences → Sync models**, and select any synced Copilot model in Chat or native subagents.

## Notes & Documentation

Starting with `0.5.0-alpha.1`, new releases use increasing SemVer without a DSH suffix. `alpha` selects the shared prerelease channel, while `dsh-0.3.0-rc.5` selects this exact host's track. Check the resolved version's `engines.dsh` before installing; `latest` remains stable-only. Hosts can have separate minor tracks such as `0.5.x`, `0.6.x`, `0.7.x`, `0.8.x`, and `0.9.x`, but a release never moves a dist-tag backward. See [distribution and installation](./docs/npm-distribution.md).

- **Scope & uninstalling**: DSH owns Auto, tools, history, and Usage; HydraFusion is out of scope. Removing the plugin unregisters its UI, header/protocol hooks, and `github-copilot-hosted` search without deleting native OAuth credentials, settings, or history. Switch Web search off `github-copilot-hosted` before removal; mixed-protocol or ID-only models left under a single native route `api` may need re-syncing after unload. Installation does not automatically run this preflight (`scripts/check-search-composition.mjs` checks for conflicting legacy Web settings).
- **Managed tool schemas**: The `github-copilot-preview` route omits `uniqueItems` from outgoing tool schemas to avoid Responses rejections; registered schemas and other routes are unchanged.
- **Documentation**: [Accounts](./docs/copilot-accounts.md) · [Model compatibility](./docs/model-compatibility-acceptance.md) · [Credits & usage](./docs/copilot-usage.md) · [Auto Review](./docs/auto-review-sampling.md) · [Distribution](./docs/npm-distribution.md) · [Contributing](./CONTRIBUTING.md) · [Agent guide](./AGENTS.md)
- **Development**: Strictly plugin-only; commits must include an `Assisted-by` trailer naming the actual assisting tool.
