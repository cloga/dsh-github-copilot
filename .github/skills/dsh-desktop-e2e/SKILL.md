---
name: dsh-desktop-e2e
description: End-to-end workflow for mirroring official DSH Desktop releases, adapting dsh-github-copilot (plugin-only), publishing to GitHub Releases and npm, installing into the local desktop profile, and running live functional acceptance with bounded self-repair.
---

# DSH Desktop End-to-End Adaptation and Acceptance

Use this repository-level skill to run the full 4-stage pipeline whenever a new
official DSH Desktop version is released or an earlier target has unfinished
stages.

Read `AGENTS.md`, `agent-contract.json`, `deployment-baseline.json`,
`docs/agent-acceptance.md`, and `docs/model-compatibility-acceptance.md` before
taking action. Never rely on stale baseline assumptions.

## Thin-Trigger Authorization Flags

Keep this repository skill free of machine-specific paths, accounts, or implicit
permissions. A caller or machine-local scheduled trigger passes explicit flags
for side-effecting local steps. **Every flag below defaults to `false` unless
explicitly authorized by the user or the user's machine-local trigger:**

| Flag | Default | Scope |
|---|---|---|
| `allowLocalDesktopUpgrade` | `false` | Run the Stage 1 verified official Desktop installer when the local Desktop version trails the target version. |
| `allowLocalPluginInstallAndRestart` | `false` | Install the Stage 2 verified GitHub Release plugin archive into the local `desktop` profile via bundled `dsh.cmd`, verify peers, and close/restart Desktop to confirm runtime loading. |
| `allowLiveModelVerification` | `false` | Run bounded real `github-copilot` model requests in a fresh temporary session to verify chat, Thinking, tools, native subagents, and applicable hosted search. |
| `maxRepairRounds` | `2` | Maximum Stage 4 -> Stage 2 repair-republish-reinstall-reverify iterations per wake/invocation. |

If a stage requires an authorization flag that is `false`, stop cleanly at that
boundary, preserve state and evidence, and report the exact pending step.

### Standing / Explicit Post-Release and Upgrade Follow-Through

Default thin-trigger flags remain `false` for unattended invocations so cloning
the repository never grants implicit local side effects. However, when the user
has granted standing post-release verification preference or explicitly
requested a local plugin upgrade/install (and has not narrowed scope, such as
code-only, release-only, or disk-only), treat
`allowLocalPluginInstallAndRestart` and `allowLiveModelVerification` as
authorized for that exact target version:

- **Do not stop halfway** after Stage 2 publication or after disk installation.
- Run the mandatory **pre-restart active-turn idle check** (`openTurn`: inspect
  `~/.dsh/sessions` — `session.v4.jsonl.zstd` or session logs — for any session
  with a `turn/start` event lacking a matching `turn/end`; wait for active turns
  to finish or ask once before interrupting).
- Proceed automatically through **Stage 3** (bundled `dsh.cmd` install, shared
  peer check, idle-safe Desktop restart, runtime load verification) and
  **Stage 4** (read-only `4.1` + bounded `4.2` live capability matrix from
  `agent-contract.json` `acceptance.postInstallVerification.capabilities` in a
  fresh temporary session) before marking the task complete.

## Execution Order and Continuity

Execute the four stages strictly in order. Never skip an incomplete prerequisite
stage. Resume any unfinished target from prior runs before starting a lower
priority candidate; if multiple newer official versions exist, prioritize the
latest and record the status of older candidates without silently closing active
work.

### Stage 1: Official Desktop Installer Mirror (`desktop-v<version>`)

1. Check `deepseek-ai/deepseek-harness` non-draft official Releases (including
   alpha/beta/rc), update manifests (`nightly.yml` with explicit channel headers
   and `stable.yml`), and official Windows x64 download endpoints. Do not treat
   npm packages or source tags alone as proof of a published Desktop installer.
2. Verify the exact official version, upstream tag/commit, file length,
   published SHA-512 (when provided), local SHA-256, and valid Authenticode
   signature. Never execute the installer during Stage 1 inspection.
3. Verify third-party redistribution licenses, copyright notices, and any required
   corresponding source archives for the exact version. Do not assume the
   repository's MIT license covers bundled third-party binaries. If license or
   corresponding-source requirements are unmet, keep bounded read-only evidence
   and block publication rather than uploading binaries.
4. Publish the unmodified official Windows x64 EXE and provenance/checksum
   materials to an independent `desktop-v<version>` GitHub Release:
   - Title it `[Desktop Mirror] DSH <desktopVersion>`. Do not rename historical mirrors.
   - Never commit the EXE to Git or mix it into plugin Releases.
   - Mark it clearly as an unofficial mirror of the unmodified official binary,
     preserve prerelease status, and never replace repository `Latest`.
   - Create a draft, upload assets, read back GitHub-hosted bytes/hashes to
     verify integrity, then publish. Never move/reuse tags or overwrite existing
     published assets; reuse and verify an existing complete mirror for the same
     version.

### Stage 2: Plugin-Only Adaptation and Dual-Channel Publication

Start Stage 2 only after Stage 1 is complete and verified for the target version.

1. Sync with the default branch without rewriting published history or seizing
   another session's worktree. Create or reuse a tracking issue.
2. Follow `AGENTS.md`'s **plugin-only** and **official-first** policies:
   - Inspect exact tagged official Core/pi-ai public APIs read-only.
   - Add targeted regressions first, implement plugin-local changes only, and
     update pins, `releaseLines`, `deployment-baseline.json`,
     `agent-contract.json`, tests, and both `README.md` / `README.zh.md` plus
     affected `docs/*.md`.
   - Never modify/patch Core or `node_modules`, add a second general wire or
     static model catalog, or bypass missing public seams silently.
3. Run only allowed local dependency-free checks; rely on the repository's
   GitHub Actions Windows/Linux exact-Core matrix for dependency install,
   typecheck, build, integration, and tarball verification.
4. Deliver through a PR with full `Documentation impact` and `Release delivery`
   sections. Once required reviews, CI checks, and branch protection pass, merge
   (squash as configured) and publish the exact same verified original tarball
   to both GitHub Releases (`v<version>`) and npm. Read back and verify the
   Release URL, tag/commit, asset SHA-256, and npm version/SRI.

### Stage 3: Local Installation and Runtime Load Verification

Start Stage 3 only after Stage 2 dual-channel publication is verified and
`allowLocalPluginInstallAndRestart` is `true`.

1. **Concurrency, active-turn idle check, and environment check**: Confirm no
   other active session is currently operating on the same local Desktop or
   `desktop` profile, and inspect the currently installed local Desktop version.
   Before stopping any running Desktop process in this stage, inspect
   `~/.dsh/sessions` (`session.v4.jsonl.zstd` or session logs) for any session
   with an open turn (`openTurn`: `turn/start` without a matching `turn/end`).
   If an active turn is running, wait for it to finish (or ask once before
   interrupting) — never silently terminate an active turn.
2. **Optional local Desktop upgrade**: If local Desktop trails the mirrored
   target version:
   - If `allowLocalDesktopUpgrade` is `false`, pause and report the version gap.
   - If `allowLocalDesktopUpgrade` is `true`, confirm the active-turn idle check
     above passes, safely close Desktop by explicit PID (after confirming no
     concurrent conflict), run the Stage 1 hash- and signature-verified official
     installer, and re-verify the installed Desktop version and bundled
     `dsh.cmd` path.
3. **Plugin installation and peer verification**:
   - Install into the `desktop` profile using Desktop's bundled `dsh.cmd` (never
     UI installation, global npm shims, or a local source/build directory).
   - Use the exact verified GitHub Release asset canonical URL, or a
     SHA-256-verified download cache of that exact Release asset when native URL
     delivery is unavailable.
   - Run preflight and shared peer checks (verify resolved
     `@deepseek-ai/dsh-authorization` and other shared peers match Desktop's
     bundled set with no stale profile-local shadowing).
4. **Idle-checked restart and runtime load check**:
   - Re-verify the active-turn idle check (`openTurn` in `~/.dsh/sessions`)
     before closing a running Desktop instance, then safely close Desktop by
     explicit PID.
   - Start Desktop **outside the agent / `computer-use` MCP process tree** so
     session teardown or idle shutdown never terminates the running Desktop
     process:
     - Do **not** launch Desktop with `computer-use` `startApp` (processes
       spawned under the MCP server or agent job object can be killed when the
       scheduled/interactive session closes).
     - On Windows, after confirming Desktop is not already running, prefer
       triggering an existing OS-managed launcher task (for example, an
       installed DSH AutoStart scheduled task via `Start-ScheduledTask`) or,
       when no task exists, launching the verified EXE detached through the OS
       shell (`explorer.exe "<verified-desktop-exe>"`) so its parent process is
       independent of the agent/MCP tree. Never create duplicate Desktop
       processes or use shell window-focus hacks.
   - Rediscover the already-running app and main window via `computer-use`
     (`listWindows` / `getApp`; never reuse stale window handles; follow safe
     welcome-skip and rediscovery rules in `docs/agent-acceptance.md`).
   - Confirm the runtime-loaded plugin version matches the target version with
     no startup errors, then continue directly into Stage 4 rather than stopping
     after disk installation or restart alone.
   - Record sanitized progress in a session-owned artifact file outside the Git
     checkout and validate it with
     `node scripts/agent.mjs local-delivery --state STATE_FILE --json`.

### Stage 4: Local Functional Acceptance and Bounded Self-Repair

Start Stage 4 only after Stage 3 confirms the exact plugin version is loaded.

**Capability-driven verification rule**: Always read
`agent-contract.json` (`acceptance.postInstallVerification.capabilities`) at the
start of Stage 4 and execute every listed capability for the authorized stage.
Repository CI (`scripts/verify-agent-contract.mjs`) enforces that every new
runtime registration in `src/index.ts` is added to that registry and referenced
here, so future plugin capabilities are automatically included in post-install
acceptance.

1. **Read-only UI, health, and plugin model-loading checks (`stage: "4.1"`, always run in Stage 4)**:
   - `runtime-load-and-peers`: Loaded plugin version matches target; zero
     startup or peer-conflict errors.
   - `account-status-and-attribution`: Models provider card shows signed-in
     status and account switch dropdown without unauthorized OAuth; completed
     native replies display `Account` attribution.
   - `model-discovery-and-preferences`: Account model catalog loads cleanly in
     Models Manage with accurate enabled/excluded preference counts.
   - `native-model-sync`: `Sync models` preview opens cleanly; enabled sets
     (including mixed-protocol models such as `gemini-4-neon` alongside
     `openai-responses` models) sync verified capabilities (`name`,
     `contextWindow`, `input` when known, protocol-aware `reasoningEfforts`, and
     headroom-safe `maxTokens` disclosed in `outputTokenDefaults`), disclose
     protocol-bridged IDs, and read back accurately without skipping models,
     while unsupported route APIs block without mutating settings.
   - `copilot-credits-and-usage-separation`: Copilot account quota (`Credits`)
     renders cleanly and remains distinct from DSH native token Usage.
   - `context-evidence-quiet-normal`: Ordinary completed turns stay quiet on
     context-incident notices with no false-positive banners.
2. **Live model capability and feature checks (`stage: "4.2"`, run when
   `allowLiveModelVerification` is `true`, inside a fresh temporary test session
   with bounded, minimal calls)**:
   - `chat-model-loading-and-switching`: Chat model picker lists the configured
     `github-copilot` models, switching to another configured model takes effect
     with a minimal reply, and the prior selection is restored if needed.
   - `native-request-headers`: Synced ID-only models (including IDs outside
     pi-ai's static catalog) succeed with zero `#512` missing-header errors.
   - `native-protocol-dispatch`: Synced models whose verified Copilot wire
     protocol differs from `providers.github-copilot.api` (e.g., `gemini-4-neon`
     on `openai-completions` under an `openai-responses` route) succeed under
     the single native `github-copilot` provider without breaking
     matching-protocol models.
   - `native-copilot-payload-guard`: Native and protocol-bridged `github-copilot`
     requests apply the tighter 6 MiB / 12-image Copilot defaults (honoring
     explicit user `llm-pi-ai` overrides), and verified pre-output HTTP 413
     payload-too-large failures recover via `IMAGE_OFFLOAD_REQUIRED` or
     `CONTEXT_WINDOW_EXCEEDED` without deadlocking chat or `/compact`.
   - `native-chat-and-thinking`: Native `github-copilot` ordinary text reply and
     Thinking / reasoning output (when advertised by the selected model).
   - `tool-calling`: Bounded tool execution on native `github-copilot` without
     schema escalation errors.
   - `native-subagent`: Native subagent model selection and bounded child
     invocation.
   - `auto-review-sampling`: When Auto Review is active on a `github-copilot`
     Responses model, reviewer evaluation succeeds without unsupported
     `temperature` errors while ordinary Chat stays unchanged (never mutate
     unrelated permission settings).
   - `hosted-search`: `Copilot search model` renders and saves cleanly via CAS;
     when `github-copilot-hosted` is configured, a bounded hosted search query
     returns grounded results (never mutate unrelated search provider settings).
3. **Stepwise diagnosis and bounded self-repair loop**:
   - On any Stage 3 or Stage 4 failure, collect sanitized diagnostics (logs, UI
     state, peer resolution, exact failing behavior) and diagnose root cause
     step by step.
   - **Plugin defect**: Loop back to Stage 2 on the same exact-Core release line
     (`alpha.N+1`), add a regression test, deliver via PR + green CI +
     dual-channel release, then re-run Stage 3 and Stage 4. Enforce
     `maxRepairRounds` (default `2`) per wake so Desktop is never restarted in
     an unbounded loop.
   - **External / non-plugin blocker** (e.g., expired local OAuth requiring user
     sign-in, missing public Core API, upstream outage): stop cleanly, preserve
     sanitized evidence, and report concrete root cause, impact, and next steps.

## Non-Overridable Safety Red Lines

No trigger flag may override these rules:

- Never silently interrupt an active DSH turn (`openTurn`: `turn/start` without
  a matching `turn/end` in `~/.dsh/sessions`); wait for active turns to finish
  or ask once before stopping Desktop.
- Never sign out, switch/mutate user accounts, or complete OAuth on the user's
  behalf.
- Never delete or rewrite existing user conversation history or unrelated
  settings.
- Never edit/patch Core source, deployed Core files, or `node_modules`.
- Never perform production fault injection, disable TLS verification, or bypass
  branch protection, CI, or third-party license requirements.
- Never leak credentials, OAuth tokens, raw sensitive payloads, or private
  conversation content into Git, issues, PRs, or reports.

## Reporting Contract

Report each layer separately and never claim completion before all four stages
pass:

1. Upstream official target version and source evidence.
2. Stage 1 Desktop mirror Release URL and integrity/license status (or blocker).
3. Stage 2 adaptation issue/PR, exact-head CI, and GitHub Releases + npm status.
4. Stage 3 local Desktop version, `dsh.cmd` install/peer check, and runtime
   loaded plugin version.
5. Stage 4 functional acceptance results (and any bounded repair iterations) or
   exact blocker and next step.
