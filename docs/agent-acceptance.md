# Agent acceptance evidence

Tracking: [roadmap #442](https://github.com/cloga/dsh-github-copilot/issues/442),
[first increment #443](https://github.com/cloga/dsh-github-copilot/issues/443).

This source-checkout tool checks **evidence consistency**, not whether a feature
works. It extends the existing Agent contract and CLI; it is not another
orchestrator, runtime plugin surface, execution attestation or merge authority.
The plugin-only and approval boundaries in [AGENTS.md](../AGENTS.md) still apply.

## Resuming a local delivery

When an installation and verification are explicitly requested, use a small,
sanitized state file in the session-owned artifact area **outside the checkout**.
The agent records observations; the command does not create or update the file:

```sh
node scripts/agent.mjs local-delivery --state STATE_FILE --json
```

This is a read-only progress aid. It reports the first incomplete stage, refuses
version mismatch or evidence older than its prerequisite, and separates bundled,
normally resolved and actually loaded peer observations. It runs no preflight,
installation, Desktop action or network call, reads no profile or credentials,
and does not verify its input. It never authenticates consent. Continue using the
exact-Core release selector, composition/peer checks and approved Desktop CLI in
[installation guidance](./npm-distribution.md), plus schema 2 below when required.
`reported-complete` is not actual execution, approval or live acceptance; required
CI and reviews remain separate. Exit 0 means no reported stage/peer uncertainty,
1 means incomplete or peer warnings, and 2 means invalid/unavailable/unsafe input.

The following is an illustrative schema, not evidence that an action took place.
Use actual UTC epoch milliseconds, or `null` for `not-run`. A versioned stage
also uses `version: null` when not run. Allowed stage statuses are `passed`,
`failed`, `blocked`, `unknown` and `not-run`; peer values are `matching`,
`mismatch` and `unknown`. A `passed` versioned stage requires a version.

```json
{
  "schemaVersion": 1,
  "target": {
    "profile": "desktop",
    "desktopVersion": "0.2.2-rc.3",
    "pluginVersion": "0.1.0-alpha.1.dsh.0.2.2.rc.3"
  },
  "stages": {
    "desktop": { "status": "passed", "version": "0.2.2-rc.3", "observedAtMs": 100 },
    "release": { "status": "passed", "version": "0.1.0-alpha.1.dsh.0.2.2.rc.3", "observedAtMs": 200 },
    "preflight": { "status": "passed", "observedAtMs": 300 },
    "installed": { "status": "passed", "version": "0.1.0-alpha.1.dsh.0.2.2.rc.3", "observedAtMs": 400 },
    "loaded": { "status": "unknown", "version": null, "observedAtMs": 500 },
    "behavior": { "status": "not-run", "observedAtMs": null }
  },
  "peers": { "bundled": "matching", "resolved": "mismatch", "loaded": "unknown" }
}
```

This entry point is limited to the `desktop` profile. The agent must bind the
state to the specific intended Desktop installation in its separate scoped task
context; this file does not identify a machine, installation path or account.
The `desktop` stage records the observed exact Desktop version, `release` the
verified exact artifact, `preflight` the required composition/readiness checks,
`installed` the installed bytes, `loaded` the public runtime version, and
`behavior` the specifically requested live checks. `installed` depends on both
release and preflight; loaded and behavior depend on their preceding stage.
Failed or blocked reports remain distinct from unknown and not-run; mismatch
and chronological stale status never become passed. Peer warnings never infer
actual loading from a bundled or ordinary Node resolution.

Keep the state content-free: no paths, credentials, identities, raw errors,
conversation content or permission grants. The checker accepts no free-form
fields, does not upload data and cannot establish how observations were obtained.
Retain the task's real authorization and action/navigation budgets separately.
After a reinstall, restart, environment change, or uncertain interruption,
invalidate and re-observe affected evidence even when versions match. The
checker cannot detect those events or attest an observation's continuing freshness.
It is not a replacement for schema 2's bounded live observations and exact-head CI.

## Workflow

1. Before implementation, agree on an issue, objective, non-goals and observable
   requirements. Define each check from the requirement, not from the eventual
   implementation. All listed requirements are mandatory.
2. Implement and run the relevant regressions. For bug fixes, demonstrate the
   old failure and corrected behavior when feasible. Independent acceptance
   should design adverse cases from the original requirements.
3. Commit the candidate, then run checks on that clean revision. Keep the
   contract, report and sanitized evidence in an explicitly selected directory
   outside the checkout. A contract can instead be committed before capture.
4. Record the full Git commit, exact contract-byte SHA-256, declared producer
   and environment, and one result for every requirement. Hash the actual
   evidence files. Do not fill in results for commands that did not run.
5. From the candidate checkout, run:

   ```sh
   node scripts/agent.mjs accept --contract CONTRACT_FILE --report REPORT_FILE --json
   ```

6. Include requirement IDs, source commit, contract digest, actual results and
   limitations in the PR. Sharing a local file is a separate, explicit action:
   inspect and sanitize it first. Never upload live diagnostics automatically.
   A later source commit requires a new report and appropriate revalidation.

`agent.mjs describe` and `plan <task>` expose this policy and the unexecuted
command with input placeholders. Schema 1 reads files and fixed Git commands only. Schema 2 additionally invokes
the existing bounded GitHub CI reader. Neither executes report-supplied commands,
follows report URLs, or operates a Desktop application.

## Contract format

Version 1 accepts exactly these fields for non-live checks. This example is illustrative, not
completed acceptance or evidence that the behavior has been exercised:

```json
{
  "schemaVersion": 1,
  "issue": 443,
  "task": "tooling",
  "objective": "Reject acceptance evidence from another source revision.",
  "nonGoals": ["No live profile access or automatic publication."],
  "requirements": [
    {
      "id": "reject-stale-commit",
      "expected": "A report for a different commit returns ACCEPTANCE_STALE_COMMIT.",
      "method": "unit"
    }
  ]
}
```

Use the owning task ID from `agent-contract.json`. The parser validates its
identifier shape, not the truth of the task assignment. There must be 1-64
uniquely identified requirements and 1-16 non-goals. IDs are lowercase
alphanumeric/hyphen identifiers beginning with a letter, at most 64 characters.
Text is nonempty and at most 2,000 characters. Methods are `static`, `unit`,
`integration`, `browser`, `review` or `manual`; a method is a declared evidence
category, never an instruction to execute code. `browser` and `manual` requirements
now require schema 2; schema 1 returns `ACCEPTANCE_LIVE_CONTRACT_REQUIRED`.

## Required live Desktop acceptance (schema 2)

This focused #451 extension also contributes to agentic engineering improvement;
it does not depend on #442's evaluator platform or multi-agent loop. A task that
explicitly requests post-upgrade UI acceptance must use schema 2, not avoid the
requirement by labeling it `unit`. Local npm restrictions still prohibit local
dependency recovery; they do not excuse skipping safe checks on an already-running
Desktop. Real UI actions use the existing computer-use tools and their permissions,
not this repository checker.

Use the same `agent.mjs accept` command and base contract/report fields, with
`schemaVersion: 2` in both documents. Add this contract field (illustrative):

```json
{
  "liveUi": {
    "expectedPluginVersion": "0.1.0-alpha.1",
    "panel": "models-manage",
    "checks": [
      { "id": "manage-reopen", "action": "reopen-manage", "outcome": "ready" },
      { "id": "refresh-settles", "action": "refresh-models", "outcome": "ready" }
    ]
  }
}
```

Every live check ID must exist in `requirements`; every `browser`/`manual`
requirement must occur in `liveUi.checks`. Define the required scenarios before
capture: success in a signed-in case cannot substitute for a missing no-account
or failure scenario. Report actions must match each required action; observing
a panel cannot satisfy a required refresh or reopen. There are 1-16 unique live checks. Expected outcomes are
`ready` or `actionable-failure` (the latter is for an explicitly required error
presentation scenario, never a generic failure waiver). Panels are only
`models-manage`, `plugin-details` or `about`.

The report adds exactly `liveUi` with:

| Field | Strict shape / allowed values |
|---|---|
| `appState` | `running`, `not-running`, `unknown` |
| `desktop` | `{version, source, observedAtMs}`; source `about` or `unknown` |
| `installed` | Same shape; source `disk-manifest` or `unknown` |
| `loaded` | Same shape; source `public-runtime-status`, `runtime-ui` or `unknown` |
| `upgradeSource` | `{kind, version, url, sha256, releaseSha256, fallbackReason, observedAtMs}` as below |
| `navigation` | 0-2 unique-method `{method, outcome, atMs, observedAtMs, observationSource}` rows |
| `handoff` | `{state, panel}`; state `none`, `requested`, `user-absent`; panel equals contract |
| `permission` | `{state, action}`; state `safe-read-only`, `approval-required`, `user-absent` |
| `steps` | 0-32 unique-check `{checkId, action, observation, startedAtMs, finishedAtMs, observedAtMs, observationSource}` rows |
| `lifecycle` | Current discovery, permitted launch, welcome, rediscovery and final observation chain below |

### Current app lifecycle, not historical readiness

Schema 2 also requires exactly this content-free lifecycle shape. This is an
illustrative shape, **not a completed report or proof that these tools ran**:

```json
{
  "discovery": { "state": "running", "atMs": 1000, "source": "list-apps" },
  "launch": { "state": "not-needed", "atMs": null },
  "welcome": { "state": "not-seen", "atMs": null },
  "rediscovery": { "atMs": 1001, "source": "list-apps", "window": "same" },
  "final": {
    "atMs": 2000, "source": "list-apps-and-get-window-state",
    "appState": "running", "surface": "target-panel"
  },
  "interaction": "clear"
}
```

Discover the app **now** using `list_apps`, never infer it is running from old
conversation evidence. Discovery `state` is `running`, `not-running` or `unknown`.
When actually not running, check existing direct authorization before asking again.
An applicable explicit restart/check approval includes launching the exact target;
it need not be reissued simply because the stop or an earlier start completed.
Follow [scoped autonomous execution](../AGENTS.md#scoped-autonomous-execution-491):
at most one same-target recovery start after fresh confirmed-not-running discovery,
only while still within the user's and tool's consent limits. Never start a
duplicate, bypass a tool refusal or infer permission from user absence.
Record the controlled `start_app` as `authorized-start-app` with a
time after discovery. Without qualifying consent use `not-authorized` and stop
that action, not independent safe work. `not-needed` and
`not-authorized` use null launch times. A launch when discovery already reports
running is invalid: do not create duplicate processes or use shell launch/focus
workarounds. The reported authorization is not an approval grant.
Schema 2 represents one observation chain, not an attempt ledger or retry authority.
If recovery needs a new chain, keep the prior attempts and task-wide budgets in
session-owned state; a replacement report cannot erase earlier failures or limits.

Welcome `state` is `not-seen` (null time), `safe-skip-observed`, `safe-skip-used`,
`auth-required` or `unknown` (positive observed time after discovery/launch).
Do not automatically label welcome as authentication failure. Inspect official
safe skip controls when present; DSH can expose **Add API Key -> Set up later**
without entering/submitting/storing any key or signing in. This is observation
guidance, not permission to click through real authentication, unsafe warnings,
or legal agreements. An actual credential requirement with no permitted safe
skip remains `LIVE_UI_AUTH_REQUIRED`; a skip not yet used/unknown welcome state
is `LIVE_UI_WELCOME_UNRESOLVED`, with next action to inspect the official skip.

After navigation or welcome dismissal, rediscover the app/window with `list_apps`
and read a fresh tree. A welcome window may disappear and be replaced by the
main window; do not retry the old window just because an action returned done
or its immediate diff was empty. `rediscovery.window` is only `same`,
`replacement` or `unobserved`, never a real window identifier/title/path.
Its positive time must be after discovery/launch/welcome; missing observation
uses null and cannot pass. Navigating and checking the target panel follows this
rediscovery. `start_app` success is not main-window readiness.

Before delivering, freshly perform app discovery **and** a UI observation.
`final` records its positive UTC epoch-millisecond time, app state and surface
(`target-panel`, `workspace`, `welcome`, `unobserved`). Only running and the
target-panel/workspace can pass, after rediscovery, navigation and all required
checks. This final observation must be no older than 120 seconds at checker
completion, no later than its clock, and within 120 seconds of the last check.
The checker re-evaluates this after its bounded CI reads. This is a bounded
report-consistency freshness rule, not proof of clock accuracy or a promise the
application remains running afterwards. Recheck if waiting/CI made it stale.

`interaction` is `clear` or `interrupted`. Interruption remains
`LIVE_UI_INPUT_INTERRUPTED`; attribute it to the tool, not verified human activity
or intent. Reread the app UI before the same tool/action retry under its existing
consent and limits. One tool-required interruption recovery is allowed per method,
within the unchanged two-method limit; subsequent interruptions remain blocked.
User disagreement with the report is new context, not a tool-permission override.
Unapproved launch, missing rediscovery,
and stale/stopped/welcome-only final state return distinct blocked codes, not
product failure or success. Existing two navigation-method limits, one panel
handoff, permission rules, installed/loaded/CI separation and GitHub-first
source constraints remain unchanged. This checker still only validates supplied
rows; it cannot know whether a real host executed any of these steps.

### Required completeness versus risk-accepted issue disposition

Controlled automatic regressions can deterministically exercise timeouts,
never-resolving promises, late responses and simulated disconnects. That is
distinct from reproducing the same faults in a production Desktop. Do not alter
system networking/proxies, credentials/accounts or trigger paid calls merely to
complete fault coverage. When only destructive or unavailable live injection
remains, record why rather than indefinitely holding a fixed issue open.

After a specific defect is fixed, relevant controlled regressions and exact-head
CI pass, published/installed/loaded-version prerequisites are satisfied and
required normal live checks no longer reproduce it, the user may accept residual
production uncertainty. Communicate "fixed / not reproduced after repair;
unmeasured faults remain; reopen on recurrence", not proven original root cause,
complete production coverage or arbitrary assumption of success.

Schema 2 reports may add an optional `disposition` object, separate from checks:

```json
{
  "decision": "accept-residual-risk",
  "userAuthorized": true,
  "defect": "specific-fix",
  "controlledRegression": "passed",
  "criticalBlocker": false,
  "productionFaults": [
    { "scenario": "timeout", "status": "not-tested", "reason": "no-safe-control" }
  ]
}
```

Only these fields are accepted. Decision is `keep-open` or `accept-residual-risk`;
defect is `specific-fix` or `unconfirmed`; regression is `passed`, `failed` or
`not-run`. Boolean authorization/blocker fields are self-reported, not permission.
The 1-4 unique production scenarios are `disconnect`, `never-resolves`, `timeout`,
`late-response`; status is `passed`, `failed`, `not-tested`. Untested reasons are
`no-safe-control` or `destructive-only`; observed pass/fail uses `observed`.
No raw errors, identities, network configuration or product content is accepted.

Only all required checks/live/version/source/real CI gates plus a specific fix,
passed controlled regressions, reported explicit authorization, no critical
blocker and no known production failure can yield
`close-with-residual-risk-and-reopen-on-recurrence`. Coverage remains `incomplete`
when a production fault is untested. Missing mandatory requirements never become
passed; known failure or critical blocker also prevents final `ok/closeEligible`.
Other dispositions recommend `keep-open`. Outputs always retain
`requiredChecksWaived: false`, `rootCauseVerified: false`,
`authorizationVerified: false`, `automaticClosure: false`. This is a bounded
decision-consistency aid, not an authenticated risk signoff, automatic issue
operation or relaxation of required CI/review/approval rules.

Versions are exact SemVer-like version strings, not paths, account names or raw
status output. Unknown version/source uses `version: null, source: "unknown",
observedAtMs: null`; known versions need a positive integer UTC epoch-millisecond
observation time. Desktop About establishes only the Desktop version. A disk
manifest establishes installation, **not loaded runtime**. A matching public
loaded-plugin version is mandatory for version-specific completion; otherwise
observations may be qualified, but final `ok`/`closeEligible` remain false.
Known different loaded versions return `LIVE_UI_VERSION_PREREQUISITE_UNMET`
with `request-exact-upgrade-permission`, not automation failure. A matching
download/checksum does not prove installation or loading. If the exact required
install/restart lacks applicable specific consent, an unavailable user leaves it
blocked; a broad request to continue acceptance never fabricates that consent.
Do not request the same authorization or emit unchanged waiting replies on each
continuation. Report the exact blocker once and preserve incomplete requirements;
host completion reminders do not turn blocked or unverified checks into passes.

### Formal upgrade source selection

Prefer the published **exact-version GitHub Release asset canonical URL**:
`https://github.com/<policy.repository>/releases/download/v<VERSION>/dsh-github-copilot-<VERSION>.tgz`.
The repository comes from `agent-execution-policy.json`; both version positions
must equal `expectedPluginVersion`. Do not use local source directories, links,
worktrees or locally built archives as formal upgrade acceptance sources.

`upgradeSource.kind` is `github-release-url` (preferred),
`verified-github-cache` (fallback only), `local-build`, `source-directory`,
`link-worktree` or `unknown`. A tgz downloaded from the canonical Release URL and
checked against the published SHA-256 is a **GitHub download cache**, not a local
build. Keep those labels distinct even though both reside on disk.

For either eligible source, record the exact version, canonical originating URL,
archive `sha256`, published `releaseSha256` and positive integer `observedAtMs`.
Both lowercase SHA-256 values must be present and equal. Preferred URL use
requires `fallbackReason: "none"`. Cache use requires the fixed reason
`native-url-unavailable` or `native-url-rejected`; convenience or a local build
is not a fallback reason. Reuse existing Release/SHA256SUMS evidence for these
facts. Never substitute a source path, mutable branch URL, npm alias, token,
signed redirect URL, account name or raw download error. Unknown values may be
null and local/unknown source kinds can be recorded, but cannot pass final
acceptance. Malformed/foreign URLs are invalid; disallowed/incomplete source
evidence yields `LIVE_UI_UPGRADE_SOURCE_REJECTED`.

This is executable **source-selection report consistency**, not an installer
or new provenance attestation. The checker does not download assets, read local
installation paths, authenticate a reported hash, prove Release existence, or
operate native UI. Results retain `upgradeSourceKind` and
`provenanceVerified: false`; an invented matching hash cannot be detected by
this checker. Actual Release/readback, archive integrity, install permission,
installed-on-disk and loaded-runtime evidence remain distinct. Do not reinstall,
restart or bypass warnings just to populate the report.

### Navigation and outcomes

Navigation methods are `accessible-control`, `supported-shortcut` or
`user-opened-panel`; outcomes are `opened`, `unchanged`, `no-candidate`. Do not
retry a method just because its action returned done with no immediate tree diff.
First obtain a fresh `get_window_state` observation. Both navigation and step
rows require `observationSource: "get-window-state"` and an observation time
strictly after the action. Observations must settle within 120,000ms and be in
recorded order; no looping or repeated check/method IDs. An opened navigation
ends navigation attempts. A second method is one supported safe alternate, not
a shell/window-manager workaround.

Step actions are `observe-panel`, `reopen-manage`, `refresh-models`; observations
are `ready`, `actionable-failure`, `error`, `timeout`, `unchanged`. For example,
record the bounded refresh interval and fresh settled ready observation; do not
interpret a transient Checking state or an action receipt as success/failure.
Actions remain subject to the real task and tool permissions. Reported permission
does not grant any. `permission.action` is `none`, `restart`, `install`,
`account-switch`, `oauth` or `paid-call`; any non-`none` or non-safe state blocks
this safe-check flow. App not running requires a blocked result unless the
separate explicit launch authorization and controlled lifecycle above apply.

If both distinct navigation attempts fail after fresh observations, return
`LIVE_UI_AUTOMATION_BLOCKED`, not product failure. The deterministic `nextAction`
requests the specified panel once; after `handoff.state: requested/user-absent`,
it waits for the user instead of asking repeatedly. Never infer consent/panel
opening from autopilot, user absence, or an automatically unanswered `ask_user`.
After the user really opens the panel, inspect it afresh and record
`user-opened-panel`; retain prior failure context locally, without resetting the
existing task/operation failure ledger. The report is not a persistent UI
executor or an interception mechanism: hiding attempts in a fabricated report
cannot be detected.

Schema 2 check `notes` are fixed codes only: `observed`, `not-run`, `blocked`,
`failed`; all `evidence` arrays must be empty. The structured live rows replace
arbitrary files/free text. Unknown fields/values are rejected; no identities,
credentials, raw errors, conversation content, screenshots or ad-hoc logs belong
in this report. Keep reports local; the tool never uploads them.

Schema 2 always invokes the existing `ci-evidence` operation under task
`String(issue)`, exact clean current commit and its existing persistent budget.
It never trusts a report's CI boolean/JSON or resets failures. Non-green/pending
CI, missing live checks, errors/timeouts, blocked permission, unconfirmed loaded
version, or incomplete handoff makes `state: "blocked", ok: false,
closeEligible: false`. A complete consistent report plus real exact-head CI can
return `state: "reported-complete", ok: true, closeEligible: true`, but this is
**report eligibility for human review**, not proof of UI execution or permission
to close an issue. `executionVerified/environmentVerified/deliveryAuthorized`
remain false; `liveUi.source` is always `report-consistency-only`. `ciVerified`
alone is real Actions-result evidence. No trusted Desktop execution source is
invented here.

## Report format

The schema 1 report has exactly `schemaVersion`, `commit`, `contractSha256`, `producer`,
`environment` and `checks`. Version is 1. `commit` is the full 40-character
lowercase Git SHA-1 of the candidate; SHA-256 Git repositories are not supported
by this version. `contractSha256` is the lowercase SHA-256 of the exact contract
file, including whitespace and line endings.

`producer` is `implementation`, `independent-review`, `human` or `ci`. This is
**self-declared**, not an authenticated identity or proof of independence.
`environment` contains exactly `node` (a three-part numeric version), `platform`
(`win32`, `linux` or `darwin`) and `core` (an exact version, optionally prerelease).
These describe the reported execution environment, not a verified live runtime.

Each check contains exactly:

| Field | Meaning |
|---|---|
| `id` | An ID in the contract; every requirement appears exactly once |
| `status` | `passed`, `failed`, `blocked` or `not-run`; no implicit skip/waiver |
| `notes` | Nonempty bounded actual result or reason, with limitations |
| `evidence` | Up to eight `{ "path": "...", "sha256": "..." } file references |

A passed check needs at least one evidence file. Other outcomes may have no
file, but need a reason. References are relative to the report's directory,
using `/` in JSON on both platforms. Paths use portable ASCII segments, with
no traversal, absolute paths, backslashes, URLs, Windows device names or alternate
data streams. Directories may be nested. Duplicate references within a check
are invalid; checks may share one file only with an identical digest.

Contract/report files are limited to 64 KiB each and must be valid UTF-8 JSON.
Duplicate object members (including equivalent escaped names), unknown fields
and nesting deeper than 32 containers are rejected.
Artifacts are limited to 1 MiB each, 64 distinct paths and 16 MiB total.
Use small sanitized result files, not raw application/credential/history dumps.
Symlink/junction artifact components and hard-linked files are rejected.
The tool reads bounded regular files, checks their identity/stability during
reading, and verifies exact artifact bytes. It does not interpret their contents.
Document changes and Git state are checked again before returning.

## Outcomes and limits

- Exit **0**: every requirement is reported passed and all document/byte checks
  passed. This is **not** a feature, CI, review or release attestation.
- Exit **1**: documents and files are consistent, but at least one requirement
  is failed, blocked or not-run. Counts preserve each state.
- Exit **2**: invalid arguments/documents, stale commit/contract, dirty checkout,
  unavailable Git/files, unsafe paths, changed files or exceeded bounds.
  Diagnostics use fixed `ACCEPTANCE_*` codes, never input contents or paths.

Results always report `executionVerified: false`, `independenceVerified: false`,
`environmentVerified: false` and `deliveryAuthorized: false`. Artifact integrity
means that the files read matched the supplied hashes, not that a test ran or
that its conclusion was correct. Requirement descriptions, notes and producer
labels still need review. A fabricated log with a matching hash cannot be
detected by this checker.

Cleanliness covers Git-visible staged, unstaged and non-ignored untracked files
at the two snapshots, including submodule status. Ignored dependencies/builds,
unobserved changes between snapshots, malicious concurrent filesystem writers,
or a compromised checker are outside this attestation. Do not use it as a
sandbox or supply credential files as evidence. It does not prove GitHub
branch protection, actual account eligibility, installed/loaded versions or
supplier behavior.

## CI and next increments

The existing `pnpm verify` runs the acceptance tooling regressions through
`test:scripts` and the policy/template checks through `verify:agent`.
`agent-contract.json` (`acceptance.postInstallVerification`) maintains the
authoritative post-install Desktop capability matrix, and
`scripts/verify-agent-contract.mjs` fails CI if any new runtime registration in
`src/index.ts` is missing from that registry or from
`.github/skills/dsh-desktop-e2e/SKILL.md`.
The PR template's **current** Core target must match `package.json`'s
`engines.dsh`; historical documents and fixtures are not rewritten.

## Repeatable end-to-end workflow skill

For repeatable cross-machine Desktop mirror, adaptation, local installation, and
functional acceptance runs, use the repository-level skill
[`.github/skills/dsh-desktop-e2e/SKILL.md`](../.github/skills/dsh-desktop-e2e/SKILL.md)
(`dsh-desktop-e2e`). For one-click installation or upgrade of the latest
verified Desktop mirror and its exact matching `dsh-github-copilot` plugin into
the local Windows `desktop` profile, use
[`.github/skills/dsh-desktop-install/SKILL.md`](../.github/skills/dsh-desktop-install/SKILL.md)
(`dsh-desktop-install`). Keep machine-local schedules as thin triggers that
invoke `dsh-desktop-e2e` and explicitly declare any local side-effect
authorizations (`allowLocalDesktopUpgrade`, `allowLocalPluginInstallAndRestart`,
`allowLiveModelVerification`, `maxRepairRounds`). Every side-effect flag
defaults to `false` in the repository skill so cloning the repository never
implicitly authorizes local profile writes, restarts, upgrades, or live calls.

This is an opt-in task-evidence pilot, not a mandatory self-reported green badge
on every PR. Required review, `release-ready` and the existing Release workflow
remain authoritative. Repository-internal tooling does not itself request a
product release, profile installation or restart.

The next increment must enforce independent evaluation in trusted execution,
bind reviewer output to the candidate and reviewed contract, protect policy/test
changes, and bound repair attempts/time/cost. Merely setting `producer` to
`independent-review` cannot implement that separation. Use native sessions/jobs
and existing Actions, not a second daemon or publication path.

After that, evaluate the engineering loop on isolated historical tasks with
held-out checks. Track full-task success, first-pass acceptance, repair rounds,
human intervention and total cost/time including failures. Small samples,
familiar tasks and unavailable production observations remain explicit limits.
Reuse [evidence-driven iteration](./evidence-driven-iteration.md) for follow-up;
no scheduling, paid calls, self-tuning or diagnostic upload is enabled here.
