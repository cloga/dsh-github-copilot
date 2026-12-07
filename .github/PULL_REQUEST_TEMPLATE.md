## Summary

<!-- Problem, owning seam, user intent, scoped changes. -->

## Expected vs Actual

<!-- Expected outcome and scope, actual commands/results. Do not check unrun commands. -->

- [ ] `pnpm install --frozen-lockfile`
- [ ] `pnpm verify` (source/test types, Agent contract, tooling tests, clean build, import smoke)
- [ ] `pnpm pack --pack-destination artifacts`
- [ ] `pnpm verify:tarball -- artifacts/dsh-github-copilot-<package-version>.tgz`
- [ ] All Windows/Linux exact current DSH 0.2.3-alpha.4 tagged-source and published-artifact CI checks passed (earlier pins are historical evidence only)

### Acceptance evidence

<!-- For acceptance pilots, identify the requirement IDs, exact source commit, contract SHA-256 and reviewed evidence references.
Run node scripts/agent.mjs accept --contract CONTRACT_FILE --report REPORT_FILE on the clean candidate checkout.
Keep local evidence outside Git; share only explicitly reviewed, sanitized artifacts. Do not upload live diagnostics.
The checker verifies document consistency and local artifact bytes, NOT execution, reviewer independence, environment truth or delivery authorization.
Missing/failed/blocked/not-run requirements are not a pass. Later commits require new evidence.
Other changes: N/A with the actual Expected vs Actual results above. See docs/agent-acceptance.md. -->

### Evidence limits

<!-- List what was not checked: actual DSH activation, browser interaction, account availability, model stream, search, remote release, local installation. Synthetic screenshots must say so. -->

### Iteration evidence

<!-- Auto routing/assessment/cost/continuity/assistance changes: reference the prior review; evidence status, policy version, window, sample/opportunity denominator and limitations; retain/change/defer decision; actual validation; follow-up owner, trigger, metric and action. Unrelated changes: N/A. Never attach raw live exports or imply CI proves the conclusions. See docs/evidence-driven-iteration.md. -->

### Documentation impact

<!-- For runtime, tooling, release-metadata, workflow or agent-contract changes:
Choose Behavior: user-facing or unchanged. Explain the behavior or why it is unchanged.
For user-facing changes, list both READMEs and at least one relevant changed docs/*.md
file in Docs, separated by commas; version-only edits do not count.
The check verifies structure and changed files, not relevance or correctness: an agent
or human reviewer must compare every affected feature, setting, limitation and evidence
claim with source and record findings here. This adds no human-only approval gate;
actual GitHub review requirements and explicit authorization boundaries still apply.
Documentation-only PRs may explain their impact without filling these fields. -->

- Behavior:
- Docs:
- Details:

## Contract checklist

- [ ] **plugin-only**: no Core source/artifact changes, `node_modules` patches, private-registry/prototype/shared-catalog mutation, or Core commit/PR/release work.
- [ ] Uses existing published public APIs; delivery does not depend on a new Core export or Core patch. Missing capabilities have an explicit limitation or plugin-local alternative.
- [ ] No second general adapter/catalog, credential store, gateway or sandbox owner.
- [ ] Credential payloads stay Host-only; no real grant, device code or sensitive response appears in fixtures, logs, screenshots or this PR.
- [ ] Both READMEs, Agent contract, baseline and tests match changed behavior.
- [ ] Any new runtime capability registered in `src/index.ts` is added to `agent-contract.json` (`acceptance.postInstallVerification`) and `.github/skills/dsh-desktop-e2e/SKILL.md`.
- [ ] Release metadata and URLs stay aligned if version changed.
- [ ] Attribution names the actual tool (`Assisted-by: DeepSeek Harness (DSH)` for DSH); no copied vendor bot or fabricated Co-authored-by identity.

## Risks and rollback

<!-- Files/owned leaves affected, migrations, what reverses the change, remaining limitations. -->

## Release delivery

<!-- Choose exactly one classification before changing versions or package contents:
repository-only: reviewed merge + required CI; no plugin version, expanded whitelist or local upgrade.
plugin-update: real runtime/compatibility/existing consumer-package impact, not a version/whitelist-only edit.
explicit-plugin-artifact: separate explicit engineering-artifact distribution request, or version-only follow-through of an already authorized plugin update.
release-recovery: infrastructure/reconciliation for an already authorized version, without changing its payload.
Details must explain the actual consumer impact (at least 20 characters).
For explicit-plugin-artifact, Authorization must identify the artifact-specific request or already reviewed/authorized plugin update (at least 20 characters); existing release follow-through needs no second approval.
Generic delivery/status questions do not grant artifact scope. The checker cannot verify the user's consent;
review the actual request. Existing shipped-file, version and immutable-byte gates remain authoritative. -->

- Classification:
- Details:
- Authorization:
- Prepared version and release channel:
- User delivery restrictions, if any:
- After reviewed merge: repository-only work is delivered; plugin updates continue through required release gates without another release prompt. Report publication separately from local installation and runtime loading.
- Published Release URL + tag/commit/assets/SHA-256, or concrete blocker and pending step (update after release):

## Approval boundary

<!-- For requested delivery, merge after required review/CI and branch protection without another approval prompt, unless the user restricted scope. Opening a PR alone does not authorize profile installation, sign-out, worktree checkout or interruption of running Sessions. Important-update publication follows AGENTS.md's standing delivery rule; other releases need an explicit request. -->

Fixes #
