---
name: independent-critic-review
description: Run an isolated read-only Critic review before opening or merging a PR, using objective diff and verification evidence without worker rationale.
---

# Independent Critic Review (L2 Inner Loop)

Use this skill after deterministic verification (`focusedTests` / `scripts-test`, `verify-agent-contract.mjs`, and `node scripts/agent.mjs check-ready --json`) passes and before opening a PR or declaring a non-trivial engineering task complete.

## Why isolation matters

Evaluating work inside the same conversation that produced it creates confirmation bias. An independent read-only Critic receives only objective evidence so defects, scope drift, and weakened assertions are caught before CI or human review.

## Protocol

1. **Generate the bounded review packet**:
   ```sh
   node scripts/agent.mjs reflect critic-packet --base origin/main --json
   ```
2. **Spawn one read-only Critic subagent** (`code-review` or `rubber-duck`) in a clean context with ONLY:
   - The original issue/user acceptance criteria;
   - The `critic-packet` output (`changedFiles`, `importantFiles`, `diffStat`, `diffExcerpt`, `rubric`);
   - The exact deterministic verification outputs (`check-ready`, tests, typecheck/build logs).
   - **Never include** the worker's chain-of-thought, justifications, or excuses.
3. **Require a strict verdict**:
   - `PASS`: No blocking defects found against the rubric. Proceed to PR creation / delivery.
   - `BLOCK`: List each blocking defect with `file:line`, violated rubric/requirement, and minimal concrete fix.
4. **Bounded repair budget**:
   - Fix confirmed `BLOCK` findings, re-run deterministic verification, and re-run Critic review.
   - Cap at **2 Critic repair rounds** per task. If a finding still fails or looks disputed after round 2, stop looping and record the friction event (`--category critic-block`) in an external session ledger before escalating once with exact evidence.

## Anti-patterns

- Do not skip deterministic tests and ask the Critic to guess whether code compiles or passes.
- Do not paste secrets, tokens, or raw OAuth grants into the review packet or Critic prompt.
- Do not let the Critic edit files directly; keep Critic read-only and Worker-owned repairs explicit.
