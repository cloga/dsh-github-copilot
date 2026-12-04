---
name: dsh-desktop-install
description: One-click installation and upgrade workflow for installing the latest verified DSH Desktop mirror release and its exact matching dsh-github-copilot plugin into the local desktop profile on Windows, with checksum/signature checks, bundled dsh.cmd installation, peer verification, and runtime load confirmation.
---

# DSH Desktop & Plugin One-Click Install

Use this repository-level skill when a user asks an agent to install or upgrade
to the latest verified DSH Desktop version and its matching `dsh-github-copilot`
plugin on Windows.

Read `AGENTS.md`, `deployment-baseline.json`, and `docs/agent-acceptance.md`
before mutating the local environment. Never hardcode machine-specific paths,
usernames, or credentials.

## Authorization Boundaries

Installing Desktop, modifying the local `desktop` profile, and closing/restarting
Desktop are side-effecting local actions:

- When the user explicitly asks to "one-click install" or "install the latest
  DSH Desktop and plugin", treat that request as authorization for the matching
  Desktop installer, bundled `dsh.cmd` plugin installation into the `desktop`
  profile, and Desktop restart/load verification, unless the user narrows scope.
- Never sign out, switch/mutate accounts, complete OAuth on the user's behalf,
  delete/rewrite user settings or conversation history, or patch Core/
  `node_modules`.
- If another active session is concurrently operating on DSH Desktop or the
  `desktop` profile, pause and report the conflict before closing Desktop.

## Step-by-Step Workflow

### 1. Resolve Target Desktop and Exact Matching Plugin Version

1. List non-draft `desktop-v*` mirror releases in `cloga/dsh-github-copilot`
   (using `gh release list` / `gh release view`) to find the latest verified
   official Desktop installer release (`desktop-v<coreVersion>`).
2. Resolve the exact matching `dsh-github-copilot` plugin version for
   `<coreVersion>` using the repository's Core-to-plugin selector:
   ```sh
   node scripts/select-core-release.mjs <coreVersion>
   ```
   - Never guess by global SemVer maximum or npm `latest` / `alpha`.
   - If the newest `desktop-v*` mirror does not yet have a published matching
     plugin release line, select the newest `desktop-v*` version that has both a
     complete verified Desktop mirror and a published matching `v<pluginVersion>`
     plugin Release, and report the newer unadapted Desktop version explicitly.
3. Read back both GitHub Releases (`desktop-v<coreVersion>` and
   `v<pluginVersion>`) and record their canonical asset URLs and `SHA256SUMS`.

### 2. Inspect Local Environment

1. Check whether DSH Desktop is currently running and inspect its installed
   version and bundled `dsh.cmd` path (typically under
   `%LOCALAPPDATA%\Programs\DeepSeek Harness\`).
2. Inspect the local `desktop` profile (`%USERPROFILE%\.dsh\profiles\desktop`)
   read-only to see the currently installed `dsh-github-copilot` version and any
   profile-local `@deepseek-ai/*` packages.

### 3. Install or Upgrade DSH Desktop (When Missing or Trailing Target)

Skip this step if the locally installed Desktop version already equals
`<coreVersion>`.

1. Download the unmodified official Windows x64 installer EXE and `SHA256SUMS`
   from `desktop-v<coreVersion>` into a session-owned temporary directory
   outside the Git checkout (prefer `gh release download` with bounded retries).
2. Verify both:
   - SHA-256 of the downloaded EXE matches the published `SHA256SUMS` entry.
   - Valid Authenticode signature (`Get-AuthenticodeSignature` status `Valid`).
   Never execute an installer that fails hash or signature verification.
3. Safely close any running DSH Desktop processes (stopping by explicit PID,
   never name-based kill commands that violate safety rules), run the verified
   installer, and confirm the installed Desktop version now equals
   `<coreVersion>` and bundled `dsh.cmd` is present.

### 4. Install Matching `dsh-github-copilot` Plugin via Bundled `dsh.cmd`

1. Prefer the exact canonical GitHub Release asset URL:
   `https://github.com/cloga/dsh-github-copilot/releases/download/v<pluginVersion>/dsh-github-copilot-<pluginVersion>.tgz`
2. If direct URL download is unavailable or rejected in the local network
   environment, download that exact Release `.tgz` and `SHA256SUMS` into the
   session-owned temporary directory, verify exact SHA-256 equality, and install
   from that verified GitHub download cache.
   - Never install from a local source checkout, worktree, link, or unverified
     local build.
3. Install into the `desktop` profile using Desktop's **bundled** `dsh.cmd`
   (never UI installation or a generic/global npm shim):
   ```powershell
   & "<desktop-install-dir>\resources\app.asar.unpacked\dsh\bin\dsh.cmd" plugin install --profile desktop "<canonical-url-or-verified-tgz>"
   ```
   (Verify exact bundled `dsh.cmd` subcommand/flags with `--help` if Desktop's
   CLI surface changes across versions.)
4. Run shared peer verification:
   - Confirm `%USERPROFILE%\.dsh\profiles\desktop\node_modules\@deepseek-ai`
     does not contain stale profile-local copies (especially
     `@deepseek-ai/dsh-authorization`) shadowing Desktop's bundled peers.
   - Do not patch or edit Core or `node_modules` files.

### 5. Restart Desktop and Verify Runtime Loading

1. Safely close Desktop if it was running during plugin installation, then
   launch Desktop via `computer-use` (`startApp` with the discovered target;
   never shell window-manager workarounds).
2. Rediscover the main window (`listWindows` / `getApp`) and inspect UI state:
   - Plugins view shows `dsh-github-copilot` enabled and running at exact
     version `<pluginVersion>` with zero startup or peer-conflict errors.
   - Models provider card loads GitHub Copilot status and discovered models
     cleanly.
   - Chat window model picker lists the configured `github-copilot` models.
3. Keep downloaded temporary files outside the Git repository checkout and clean
   up only temporary files created by this installation run when no longer
   referenced.

## Reporting Contract

Report each layer separately:

1. **Resolved versions**: target Desktop `<coreVersion>` (`desktop-v<coreVersion>`)
   and exact matching plugin `<pluginVersion>` (`v<pluginVersion>`).
2. **Desktop installation**: skipped (already current) or upgraded, with EXE
   SHA-256 and Authenticode verification status.
3. **Plugin installation**: bundled `dsh.cmd` command result, source kind
   (`github-release-url` or `verified-github-cache` with SHA-256), and shared
   peer check result.
4. **Runtime verification**: confirmed loaded plugin version in running Desktop,
   Models card load status, and Chat model picker load status (or exact blocker).
