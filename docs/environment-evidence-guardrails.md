# Environment and CI evidence guardrails

Tracking: [issue #451](https://github.com/cloga/dsh-github-copilot/issues/451).

The guarded entry point makes the execution choice explicit. It is deliberately
separate from the opt-in acceptance-evidence consistency checker and the #442
engineering roadmap; it is not an evaluator, agent loop, daemon, or product
runtime feature.

## Select one bounded operation

Use a stable task identifier (normally the issue number) and choose the
environment explicitly:

```sh
node scripts/agent.mjs guard --task 451 --environment local-auxiliary --operation scripts-test
node scripts/agent.mjs guard --task 451 --environment github-actions-evidence --operation ci-evidence --head FULL_40_CHARACTER_COMMIT
```

`local-auxiliary` runs only the fixed, dependency-free Node script test set.
It does not install or restore packages, build, typecheck, or run integration
tests. `dependency-install` is refused before a child process can start; the
guard never changes registry sources, retries installs, widens permissions, or
changes machine/network/credential configuration.

`github-actions-evidence` reads the real GitHub Actions REST results through
the authenticated `gh` CLI. It requires the explicit head to equal the current
clean checkout HEAD, the origin to identify this repository, the active
`.github/workflows/ci.yml` workflow, a completed successful run for that exact
head, and successful results for both Windows/Linux `verify` and
`Published adapter` matrix jobs plus `release-ready`. Distinct runs are ordered
by workflow run number, then run ID; attempt numbers order only attempts of
the same run. An older successful rerun cannot mask a newer failed or pending
run. Missing or invalid run ordering metadata is rejected. The normal `release` job
may be absent or skipped; it is not a required verification job. Failed,
cancelled, in-progress, stale, missing, mismatched, or skipped required results
are rejected. No report JSON, local `passed` label, session status, or inferred
workflow name is accepted as a substitute.

Each allowed operation has two execution failures per task/operation in the
worktree's Git metadata. Failed local checks and unavailable/malformed GitHub
reads consume this budget. Successfully read but unacceptable CI evidence does
not: missing or running results return `state: "blocked"` with
`evidenceState: "not-ready"`; failed, cancelled, stale or mismatched evidence
returns `evidenceState: "rejected"`. Neither state passes verification, but later
explicit reads can accept newly completed evidence without a pending-state
lockout. There is no automatic polling or retry.

Execution-failure counts survive ordinary continuation, pending results and
successful calls; there is no reset option. Once exhausted, the entry point returns
`GUARD_FAILURE_BUDGET_EXHAUSTED` without executing the operation. State is local
to that Git worktree and capped at 128 task/operation records; it is not a
defense against deliberate deletion or tampering with Git metadata. Each
evidence check stops after at most three non-paginated `gh api` calls, each
with a 15-second process timeout; it performs no application-level retry loop.

## Enforcement and evidence limits

These checks apply only when an operation is routed through
`scripts/agent.mjs guard`. They cannot intercept an agent or user running an
arbitrary shell command directly, and are not a sandbox or permission boundary.
The local tests validate the guard's behavior, not external workflow execution.
CI-green proves only that the named required jobs passed for the exact commit;
it does not establish live DSH configuration, loaded plugin state, account or
supplier behavior, business/field acceptance, or completion of a broader
engineering roadmap.

For DSH `0.3.0-rc.5`, the isolated published-artifact fixture provides the
same Cordis `include` and `group` `1.2.1` peers as the repository lockfile
and checks that public app boot resolves those exact entries (#566).
[pnpm resolves peers from the parent graph](https://pnpm.io/how-peers-are-resolved);
the [published app-boot manifest](https://registry.npmjs.org/@deepseek-ai%2fdsh-app-boot/0.3.0-rc.5)
declares both as peers. Recheck these pins when the exact Core target changes.
Keep strict peer validation, without transitive overrides or runtime changes.

The full dependency install, build, type, unit/integration and package gates
remain the existing GitHub CI workflow. On a local checkout, run only the
guarded dependency-free script tests; do not repeatedly attempt local dependency
recovery when the configured network cannot reach npm.

## Autonomous field acceptance is a separate required evidence track

For explicitly requested post-upgrade Desktop acceptance, use schema 2 of
[the existing acceptance contract](./agent-acceptance.md#required-live-desktop-acceptance-schema-2).
It composes this exact-head CI reader (same issue/operation budget, no reset)
with bounded content-free live evidence. CI success alone, installed-but-not-loaded,
not-run UI, automation-blocked, errors/timeouts and unapproved actions cannot
produce final acceptance or closure eligibility. A complete report is still
only a consistency judgment, not trusted proof that a UI tool ran.

Safe checks on an already-running application remain required despite local npm
restrictions. An action returning done or no immediate tree diff needs a fresh
post-action observation before any failure conclusion. Use at most two distinct
supported navigation methods, then request the specified panel once; do not
equate user absence with permission or with a panel actually opened. Repository
scripts never control Desktop, activate windows via shell, install/restart, or
authorize account/OAuth/paid operations. See AGENTS.md for the controlled workflow.

Formal upgrade evidence also enforces GitHub-first source selection: the exact
published Release asset URL is preferred; a verified GitHub-downloaded tgz is
only a separately labeled cache fallback with matching recorded archive/Release
SHA-256 and a fixed native-URL failure reason. Local builds/source directories/
links/worktrees are not eligible. This validates reported selection, not remote
asset existence, authenticated provenance, installation permission or loading.

Current-app evidence must begin with fresh discovery, not a historical "opened"
claim. Explicitly authorized startup uses controlled `start_app` once, followed
by real rediscovery/observation; no shell/window-manager workaround. Welcome UI
requires inspection for an official safe skip before concluding authentication
is required. A skip may replace the welcome window with a new main window:
rediscover and observe it instead of repeating actions on the old window.
Final handoff requires a fresh timestamped current running app and target-panel
or workspace observation, not the launch receipt or old success. The validator
checks this bounded lifecycle report, not actual host execution; it never stores
real app paths, window IDs, workspace titles, credentials or conversation content.

Mandatory acceptance completeness is separate from issue disposition. Untested
production fault injection may remain explicit residual risk after a specific
fix, passing controlled regressions/CI, satisfied release/install/load premises
and nonreproducing required live checks. With explicit user risk acceptance,
recommend closure with residuals listed and reopen-on-recurrence; never rewrite
untested results, claim a proven root cause or auto-close issues. Known failures,
critical gaps and mandatory unmet checks cannot use this exception. Optional
schema 2 disposition records enforce that distinction without an extra platform.
