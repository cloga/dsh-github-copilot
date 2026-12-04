---
name: harness-reflection
description: Distill cross-session agent friction, failed CI runs, and user corrections into deterministic checks or concise on-demand skills without bloating AGENTS.md.
---

# Cross-Session Harness Reflection (L3 Outer Loop)

Use this skill periodically (for example weekly or after a cluster of PRs/failures) to turn real agent friction into durable harness improvements without letting instructions grow unbounded.

## Inputs (low-noise friction signals only)

Gather only high-signal friction events rather than raw full transcripts:
1. External friction ledger entries recorded outside the checkout via:
   ```sh
   node scripts/agent.mjs reflect record --ledger <EXTERNAL_JSONL> --category <CAT> --task <TASK> --root-cause <CAUSE> --summary "<concise summary>" --resolution "<fix>" --json
   ```
2. Recent failed GitHub Actions CI runs or PR review blocks (`gh run list` / `gh pr view`).
3. Repeated user corrections or session retries (when cross-session history is available).

Never store the ledger inside the repository checkout, and never log credentials, tokens, or private user content.

## Distillation workflow

1. **Summarize and classify friction**:
   ```sh
   node scripts/agent.mjs reflect summarize --ledger <EXTERNAL_JSONL> --window-days 7 --json
   ```
2. **Apply the Promotion Funnel strictly in priority order**:
   1. **`deterministic-check` (highest priority)**: If a failure is mechanically detectable (missing contract invariant, version mismatch, bad import, missing test), sink it into `scripts/verify-agent-contract.mjs`, `scripts/agent.mjs check-ready`, or a unit test. Never rely on a prose reminder when code can enforce it.
   2. **`on-demand-skill`**: If a failure comes from a recurring multi-step workflow (release recovery, debugging pattern, platform quirk), create or refine a concise `.github/skills/<name>/SKILL.md` with clear triggers, steps, and anti-patterns.
   3. **`user-memory`**: If a recurring user correction is a cross-repository personal workflow preference, store or upvote a concise user memory.
   4. **`discard`**: Drop one-off transient infrastructure glitches or isolated model slips; do not pollute long-lived instructions.
3. **Prune before adding (anti-bloat check)**:
   - Inspect `health.agentGuideBytes` vs `health.agentGuideMaxBytes` (`102400` bytes). Keep `AGENTS.md` strictly under budget by moving specialized prose into `.github/skills/` or `docs/`.
   - Review `health.skills` for stale, overlapping, or invalid-frontmatter skills and merge or remove obsolete guidance.
4. **Promote only through reviewed, tested PRs**:
   - Never silently mutate `main`.
   - Open a small `repository-only` PR containing each promoted script check/test or skill update, verify with `node scripts/agent.mjs check-ready --json` and `pnpm test:scripts`, and pass the independent Critic review before merging.
