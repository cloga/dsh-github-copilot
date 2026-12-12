# Upstream DSH adaptation automation

## Layer 1: GitHub Actions

`upstream-adapt.yml` runs at 01:00 UTC (09:00 China Standard Time) or by manual
dispatch on `main`. `target_version` is an exact version or blank for automatic
selection. `include_prerelease` defaults to `true`; `dry_run` defaults to
`false`.

1. Enumerate official Core tags without downgrading from `package.json`'s exact
   host; an explicit target probes only that tag. Resolve tag provenance
   from the official GitHub repository to an exact commit, without claiming a
   Git tag signature. Verify the official npm `@deepseek-ai/dsh-llm-pi-ai`
   tarball SHA-512, the Windows x64 stable/nightly feed SHA-512 when
   advertised, and the installer’s DeepSeek Authenticode signature even on
   dry runs. For older tags no longer in the feeds, probe the same official
   versioned CDN paths and require the same signer. HTTP 404 skips
   that artifact; a transient error, signature or hash mismatch fails closed.
   An unavailable manual target does not fall back.
2. For a newer candidate outside dry run, reuse Windows
   Ops' pinned extractor and ASAR reader. Never execute an installer. Project
   the descriptor into `tests/fixtures/desktop-shared-package-contracts.json`,
   synchronize `package.json` and generate `pnpm-lock.yaml` on the runner using
   the repository-pinned pnpm. No plugin version, release metadata or qualified
   deployment lock is rewritten by the workflow.
3. Check the unchanged qualified base and then the frozen candidate on
   Windows and Linux. The candidate checks the exact Core checkout and
   Desktop package graph, source/test types, build, unit/tooling tests, import
   smoke and archive shape. The one Vitest assertion that compares the
   package to the old qualified baseline runs on the unchanged base and in
   normal PR CI; the other Vitest cases also run on the candidate.
   Candidate packing skips the release-only hooks
   after building; protected PR CI and release workflows still run their normal
   pinned gates. Reports bind the base and staged Git tree to numeric exit
   codes. Install, artifact, runner and mismatched-report failures stop before
   publishing. An equal baseline or dry run does not push.
4. Publish only the three sync files on `chore/upstream-dsh-sync`. A failing
   candidate is handed off as a Draft; a passing one is labeled
   `ready-for-owner`, with the tested head SHA. GitHub's readiness API cannot
   condition promotion on that SHA, and the rolling branch accepts external
   writers. The workflow leaves passing proposals Draft until a maintainer
   verifies the recorded SHA and marks them Ready. The publisher never
   overwrites an open PR or an unrecognized head. It can reuse an unchanged
   publisher-generated head after interruption or when a newer version
   supersedes a closed proposal. It never merges or releases.

The built-in token currently cannot create PRs in this repository. Before
enabling writes, a repository owner must install a GitHub App on this repo
only, with Contents and Pull requests read/write, and set the repository
variable `UPSTREAM_ADAPT_APP_ID` and Actions secret
`UPSTREAM_ADAPT_APP_PRIVATE_KEY`. The publish job only requests those two
permissions and fails before pushing if the App is unavailable. Probe,
prepare and validate do not get the App token, and dry run needs no App.
The repository-wide create/approve setting and branch protection stay unchanged.

```sh
gh workflow run upstream-adapt.yml --repo cloga/dsh-github-copilot -f dry_run=true
```

## Layer 2: scheduled agent handoff

The existing `web-agent-hub` `dsh-plugin-adapt` job should look for the open
Draft PR from `chore/upstream-dsh-sync` to `main` with the `upstream-adapt`
version marker **and** `<!-- upstream-adapt-state: handoff -->`. Ignore
`ready-for-owner` Drafts. Use the exact Core commit, failed stages and run URL in that PR;
deduplicate by PR number and head SHA. If absent or already handled, exit. Keep
review and PR checks on the existing PR, not a second PR.

Use `cloga/dsh-windows-ops`'s `deployments/core-upgrade-scope.json` as the
read-only official-first planning checklist. In the Copilot plugin, repair
adapter code, regressions and exact-host qualification fixtures as needed; do
not download/install Desktop, regenerate the lockfile locally, mutate Core, or
change Ops deployment locks. If dependency declarations must change again,
request a new runner-prepared lock rather than hand-editing it. An owner reviews
release version and exact-host qualification separately from this handoff.

## Verified workflow contracts (2026-12-12)

Recheck when the Desktop feed/ASAR format, GitHub token semantics or pnpm
lockfile workflow changes. [GitHub workflow triggers][triggers] and
[concurrency][concurrency] govern the single-writer workflow and approval
boundary. [pnpm install][pnpm] documents the lockfile-only/frozen split.
The authorized Windows Ops checkout at `75aed230850d` already implements a
bounded data-only NSIS extractor and ASAR reader. Reuse it instead of running
installers, writing a new archive reader, or sharing write credentials with
upstream code. Candidate and publication decisions are covered by
`tests/scripts/upstream-adapt.test.mjs`.

[triggers]: https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow
[concurrency]: https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency
[pnpm]: https://pnpm.io/cli/install
