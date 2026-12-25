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

- When the user explicitly asks to "one-click install", "upgrade", or "install
  the latest DSH Desktop and plugin" — or has granted standing post-release
  verification preference without narrowing scope — treat that request as
  authorization for the matching Desktop installer (when trailing), bundled
  `dsh.cmd` plugin installation into the `desktop` profile, shared peer
  verification, an **idle-checked Desktop restart**, runtime load verification,
  and continuation into `dsh-desktop-e2e` Stage 4
  (`agent-contract.json` `acceptance.postInstallVerification.capabilities`).
- Never silently interrupt an active DSH turn (`openTurn`: a `turn/start` event
  without a matching `turn/end` in `~/.dsh/sessions`); wait for it to finish or
  ask once before stopping Desktop.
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
3. Before stopping any running DSH Desktop process, perform the mandatory
   pre-restart active-turn idle check from Step 5 (inspect `~/.dsh/sessions` for
   any open turn; wait for idle or ask once before interrupting). Once idle (or
   explicitly authorized), safely close Desktop by explicit PID (never
   name-based kill commands that violate safety rules), run the verified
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

### 5. Pre-Restart Active-Turn Idle Check, Restart, Runtime Load Verification, and Stage 4 Follow-Through

1. **Mandatory pre-restart active-turn idle check**: Before stopping any running
   Desktop process, inspect `~/.dsh/sessions` (`session.v4.jsonl.zstd` or
   session logs) for any session with an open turn (`openTurn`: a `turn/start`
   event without a matching `turn/end`).
   - If an active turn is running, wait for it to finish (or ask the user once
     before interrupting) — **never** silently terminate an active turn.
2. **Safe close, detached restart, and runtime load check**: Once all sessions
   are idle (or explicit interruption consent is granted), safely close Desktop
   by explicit PID if it was running during plugin installation, confirm no
   Desktop process remains running, and launch Desktop **outside the agent /
   `computer-use` MCP process tree**:
   - Do **not** launch Desktop via `computer-use` `startApp`, because a Desktop
     process spawned under the agent or MCP server tree can be terminated when
     the session exits or idles out.
   - On Windows, prefer triggering an existing OS-managed launcher task (for
     example, an installed DSH AutoStart scheduled task via
     `Start-ScheduledTask`) or, if none is configured, starting the verified
     Desktop EXE detached via `explorer.exe "<verified-desktop-exe>"`. Never
     spawn duplicate instances or use shell window-focus workarounds.
3. Rediscover the already-running main window via `computer-use` (`listWindows`
   / `getApp`) and inspect UI state:
   - Plugins view shows `dsh-github-copilot` enabled and running at exact
     version `<pluginVersion>` with zero startup or peer-conflict errors.
   - Models provider card loads GitHub Copilot status and discovered models
     cleanly.
   - Chat window model picker lists the configured `github-copilot` models.
4. **Continue into Stage 4 verification**: After Step 5 confirms the target
   plugin version is loaded in the running Desktop runtime, continue into
   `dsh-desktop-e2e` Stage 4 (`agent-contract.json`
   `acceptance.postInstallVerification.capabilities`, executing read-only `4.1`
   checks and bounded `4.2` live capability checks in a fresh temporary
   session). **Never mark a local upgrade complete after disk installation
   alone** when Desktop has not been restarted, confirmed loaded at
   `<pluginVersion>`, and verified through Stage 4 (unless the user explicitly
   narrowed scope to disk-only install).
5. Keep downloaded temporary files outside the Git repository checkout and clean
   up only temporary files created by this installation run when no longer
   referenced.

## Reporting Contract

Report each layer separately and never claim completion after disk installation
alone:

1. **Resolved versions**: target Desktop `<coreVersion>` (`desktop-v<coreVersion>`)
   and exact matching plugin `<pluginVersion>` (`v<pluginVersion>`).
2. **Desktop installation**: skipped (already current) or upgraded, with EXE
   SHA-256 and Authenticode verification status.
3. **Plugin installation**: bundled `dsh.cmd` command result, source kind
   (`github-release-url` or `verified-github-cache` with SHA-256), and shared
   peer check result.
4. **Idle check and runtime verification**: `~/.dsh/sessions` active-turn idle
   check result, confirmed loaded plugin version in running Desktop, Models card
   load status, and Chat model picker load status (or exact blocker).
5. **Stage 4 post-install verification**: results of `dsh-desktop-e2e` Stage 4
   (`agent-contract.json` `acceptance.postInstallVerification.capabilities`,
   `4.1` + authorized `4.2` checks) or exact blocker / user-narrowed scope.
