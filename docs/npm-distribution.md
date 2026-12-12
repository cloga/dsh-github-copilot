# GitHub Copilot for DSH: distribution and installation

The npm package and repository remain `dsh-github-copilot`. Every new version
is distributed through an immutable GitHub Release and public
npm, using the **same original verified tarball**. Package bootstrap is complete;
subsequent publication uses the configured OIDC Trusted Publisher. Earlier
Release-only policy and one-time bootstrap tooling are historical.

Not every repository change creates a new plugin version. Agent guidance, CI,
tests and unshipped engineering tools normally deliver through reviewed merge
and required CI alone; they do not require users to install or restart anything.
Classify consumer impact before changing a version or package whitelist. Do not
add engineering files to the package merely to justify publication. Distribution
of such an artifact needs its own explicit plugin-artifact request; a generic
delivery or release-status question does not expand scope. Existing shipped-file
and immutable-byte gates remain unchanged. See
[delivery classification](../AGENTS.md#classify-delivery-before-packaging-502).

## Self-contained plugin packaging (#553)

`dsh-github-copilot` follows a **reuse-first, bundle-fallback** runtime
dependency policy so installing a verified release archive into a profile with
pinned host peers requires zero external npm fetches (preventing failures on
registries enforcing supply-chain cooling-off windows when the host already
ships the exact signed package):

- **Reuse host/shared packages**: DSH Core, Cordis, and Schemastery remain
  exact `peerDependencies`, `react` remains a `dsh.client.external` singleton,
  and `@earendil-works/pi-ai` (bounded allowlist `1.8.0` or `1.9.0`, `#555`) is
  resolved at runtime from the required `@deepseek-ai/dsh-llm-pi-ai` peer via
  `src/host-pi-ai.ts` (enforcing exact allowlisted version, safe
  package-internal `exports` without traversal/symlink escape, and
  single-instance manifest/version parity in `src/native-copilot-access.ts`).
- **Bundle non-shared plugin runtime libraries**: Pure-JS plugin-owned
  libraries (`zod@4.6.6` and `undici@6.28.1`) are bundled directly into `lib/`
  by `tsdown` and attributed in `THIRD_PARTY_NOTICES.md`. All three packages
  remain pinned in `devDependencies` for compilation and testing, leaving zero
  runtime `dependencies` in the published `package.json`.
- **Mechanical gates**: `verify-package.mjs`, `verify-tarball.mjs`, and
  `verify-desktop-package-graph.mjs` enforce zero runtime `dependencies`,
  `THIRD_PARTY_NOTICES.md` presence, and zero undeclared bare imports in
  `lib/*.js`; `verify-install-smoke.mjs` verifies `--offline` tarball
  installation against pinned host peers only, exercising host `pi-ai`, bundled
  `zod`, and bundled `undici` loopback dispatch. Self-contained packaging does
  not relax SHA-256 checks, profile composition preflight, or registry policies.

## Authorization and readiness

Use approved registry access and build environments.
A blocked corporate registry is not authorization to use a VPN, proxy, mirror,
personal device or CI as a bypass. Local synthetic registry tests do not prove
connectivity, publication rights or live Desktop compatibility.

Versions align package, deployment baseline, both README URLs and annotated tag.
Channel is `alpha`, `beta`, `rc` or stable `latest`; never silently rename a
package, move/reuse tags, repack immutable assets or publish placeholders.

## Exact-Core release lines

Starting with `0.5.0-alpha.1`, releases use increasing `X.Y.Z` or
`X.Y.Z-(alpha|beta|rc).N` with no embedded host suffix. The exact host is
declared by `engines.dsh`, matching Core peers and the deployment baseline.
Separate hosts can use minor tracks such as `0.5.x` and `0.6.x`; plan their
version and channel order so the shared dist-tag never moves backward.
Published historical versions and releases remain unchanged and parseable.

`deployment-baseline.json.releaseLines` is the explicit selection map. It retains
published anchors Core `0.2.0-rc.2` → plugin `0.4.2-alpha.15` and Core
`0.2.1-alpha.4` → plugin `0.4.2-alpha.16`. A static `pending` entry records
the source snapshot, not permanent proof that its version is unpublished.
Run `node scripts/select-core-release.mjs <exact-Core>` in a current source
checkout or verified package. This read-only command looks up the mapped exact
GitHub Release and npm version; it verifies the non-draft release, prerelease
flag, named tarball/checksum assets and exact npm `engines.dsh` before returning
an npm spec and Release/archive URLs. If a pending candidate is absent from
either channel, a recorded same-host `previousVersion` is eligible only after
the same checks; without that anchor the selector reports pending or incomplete.
Unknown hosts and network/auth/invalid metadata errors fail explicitly.
The selector checks metadata and named assets; it does not run
CI, download and hash the assets, compare npm tarball bytes, or verify a loaded
Desktop. Check those separately. This map is a reviewed snapshot, not an
automatic updater hook.

The shared npm `alpha`, `beta`, `rc` and stable-only `latest` dist-tags
select channels, **not** host compatibility. An additional `dsh-<host>` dist-tag
selects the exact host track, for example `dsh-github-copilot@dsh-0.2.3-alpha.4`.
Resolve it and check `engines.dsh` before installing; use the exact verified
version for reproducible installs. For this release, `alpha` and
`dsh-0.2.3-alpha.4` are expected to point to `0.5.0-alpha.1`; `latest` is not
written by the prerelease.

Read-only inspection of official alpha.5 CLI `apps/cli/src/plugin.ts`,
`packages/boot/plugin-manager/src/operations.ts` and native boot compatibility
contracts establishes install-spec handling and exact engine admission.
Registry specs use pnpm's selected version and engine preflight; git/tarball
specs rely on post-fetch admission. These are not consumption of this
plugin-owned map. No compatibility-aware
native updater integration is qualified here. Continue to use separately approved
exact-version/profile commands and the applicable Desktop CLI/preflight checks;
the dist-tag alone does not make an incompatible package safe or migrate a profile.

Plugin releases use `GitHub Copilot for DSH v<version> (for DSH <host>)`.
Desktop installer mirrors are separate `desktop-v<desktopVersion>` releases
titled `[Desktop Mirror] DSH <desktopVersion>`. The repository documents mirror
delivery but its automated release workflow publishes only the plugin.

## Trusted publishing

[npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing)
requires npm 11.21.0 or later on the npm 11 line for OIDC dist-tag management.
Publishing uses Node 24 and pinned npm 11.21.0;
development retains the package's pnpm pin.

| Publisher field | Value |
|---|---|
| Provider | GitHub Actions, GitHub-hosted runner |
| Owner / repository | `cloga` / `dsh-github-copilot` |
| Workflow | `ci.yml` caller, not reusable `release.yml` |
| Environment | Unset |
| Allowed actions | Direct `npm publish` and **Allow npm dist-tag** |

Caller and reusable workflow grant `id-token: write`. No normal release uses
`NPM_TOKEN` / `NODE_AUTH_TOKEN` or persistent-token fallback. Direct publication
permission is explicit, not implied by a stage. Staged publication is separately
approved, pending npm maintainer review/2FA, not live; it reserves the version.
[`npm stage publish`](https://docs.npmjs.com/cli/v11/commands/npm-stage/) requires
an existing package and cannot bootstrap one. Do not change auth/2FA policy to
repair publication.

**Before merging the first clean-version release**, a package maintainer must
confirm `ci.yml` has **Allow npm dist-tag** in npm package settings; this is
independent of publish access and off by default. Check the registry setting,
not `npm whoami` or an anonymous `npm dist-tag ls`.

## Same bytes, recovery and tags

The non-cancelling repository release concurrency group serializes publication.
External publishers must coordinate; dist-tags are not atomic CAS.

On an uncancelled main push, the caller requires a successful `release-ready`
gate even though the PR-only documentation check is skipped. Cancelled runs and
failed or skipped gates cannot invoke publication; PRs still require the
documentation check. Eligibility is not proof of publication.

After the complete compatibility gate, pack once with
`pnpm --config.ignore-scripts=true pack --pack-destination artifacts`.
Verification already built/prepacked. Recovery downloads the original uploaded
archive, verifies tag/source, size/digests, SHA-256/SHA-512 and build equality,
and never repacks/overwrites immutable bytes. Release assets include
`SHA256SUMS`; npm receives that same archive with lifecycle scripts disabled.
When the tagged package declares `releaseNotes: "CHANGELOG.md"`, publication
uses only the exact matching version section from that tracked checkout.
Clean-version releases prepend deterministic package, version, host and exact
npm install instructions. Reconciliation requires the identical title and body;
historical tags retain the original rendering.

Only registry E404 establishes absence. Auth, TLS, malformed metadata and network
failures stop delivery. Existing exact versions require matching SRI and a
same-channel tag at that version or newer; conflicting bytes fail closed.
Visibility can lag a successful write. After successful/uncertain publication,
wait for visibility and reconcile read-only; **never automatically republish**.
After readback proves the npm version, exact host, SRI and exact new main
channel pointer, the workflow may add the host tag once and read it back.
It refuses to overwrite a newer or mismatched host pointer. Existing versions
and recovered artifacts are read-only: if a host tag is missing after an
uncertain write, a maintainer must first verify the original npm bytes, main
pointer and exact host, then repair only that tag before rerunning verification.
Never republish, move a newer pointer backward, or fall back to persistent
tokens in CI. Report GitHub tag/commit/assets/SHA-256 and npm version/SRI and
both dist-tags separately. One channel succeeding is partial delivery.
[Read-only reconciliation](./npm-publication-readback.md).

Historical versions can retain a DSH suffix and follow the old readback contract.
The historical cross-host exception is read-only; every new npm write must
advance its channel, even when recovering a historical version.
For publisher-only recovery changes after an
immutable release, the existing release plan selects the original annotated
tag's source SHA. The normal workflow recovers its original archive and uses
the separately checked-out current publisher only after byte comparison; it
never binds the immutable tag to the publisher revision or repacks the release.

Contract references (verified 2026-12-12; recheck when changing the npm CLI
pin, Trusted Publisher permissions or the DSH pin):
[SemVer precedence](https://semver.org/#spec-item-11),
[npm 11.21.0 dist-tag implementation](https://github.com/npm/cli/blob/v11.21.0/lib/commands/dist-tag.js),
and [DSH `readPluginMeta` at `0.2.3-alpha.4`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/packages/boot/app-boot/src/package-meta.ts).
DSH reads `meta.title` from the exported `./locale/en.json` without running
plugin code; no undocumented `displayName` field or package rename is needed.

## Installation preflight still applies

Desktop's native package manager accepts an exact verified npm spec, not a URL
or local archive. Generic/global CLI entry points must not be assumed to manage the reserved
`desktop` profile. Qualify Desktop's dedicated entry below.

Neither entry replaces the checksum-verified package's
`scripts/check-search-composition.mjs` preflight. Official `composeProfile()`
writes the empty `cordis.yml` root during normal launch, including resolved
Desktop profiles. `NONEMPTY_DISPOSABLE_PROFILE_ROOT` must therefore stop
installation/startup until its contents are preserved and reviewed.

A nonempty root may be reconstructible from existing bundles and persistent
patches, but must never be assumed disposable. Establish complete equality
through public composition and recheck source hashes before any separately
approved normalization. Installation approval is not blanket configuration
deletion approval. Check actual shared-peer resolution for stale profile-local
shadows; do not patch/copy peers as a plugin compatibility workaround.

### Desktop-bundled CLI on official rc.2

Read-only inspection of official `@deepseek-ai/dsh-desktop-host@0.2.0-rc.2`
`lib/cli.js` confirms `runDesktopCli` calls public `runCli` with
`manageDesktopProfile: true` and bundled pnpm through Electron Node mode.
This capability is specific to the qualified entry, not a global shim or an
unverified future release.

Resolve the intended installation's `resources\runtime\cli\bin\dsh.cmd`, verify
its owning version/public entry and exact profile/home/anchor; do not rely on
PATH. With explicit installation approval, verified bytes and `supported: true`:

```powershell
& '<verified Desktop installation>\resources\runtime\cli\bin\dsh.cmd' plugin --profile desktop add '<absolute path to verified release.tgz>'
```

This example grants no action permission or universal offline guarantee.
Dependencies still require an approved registry or complete authorized cache.
CLI support does **not** override composition safety: when preflight fails,
no add, root rewrite or
restart followed merely to get past that diagnostic is authorized.
Use one writer, a private metadata backup, guarded edits and full package/bundle/
patch/peer readback. Installed-on-disk and loaded runtime remain distinct.
Stopping/restarting requires separate restart approval.

## Controlled offline CLI maintenance for standalone profiles

This installs a prebuilt verified Release using existing authorized caches;
it is not permission to bypass organizational registry restrictions.
It does not fix TLS or prove public npm health. **Do not use this path
unchanged for a Desktop-managed/reserved profile**: qualify Desktop's own entry
and retain independent preflight/approval checks.

1. Obtain explicit installation approval for exact version/profile. Resolve
   standalone CLI, install anchor, home and profile; do not infer ownership from
   PATH or target reserved Desktop with a generic entry.
2. Verify original Release bytes with an independently trusted SHA-256,
   package name/version and safe archive layout. Extract only that artifact,
   never a substitute local build or repack.
3. Run `scripts/check-search-composition.mjs` with all startup patches and require
   `supported: true`. Unknown/conflicting composition stops before mutation.
4. Keep one writer. Take a private backup of package/lock/bundle/patch metadata
   and record rollback bytes. Do not copy credential stores, `.env` or browser
   storage. Host shutdown needs separate permission.
5. Invoke the qualified CLI:

   ```sh
   dsh plugin --profile web add /absolute/path/to/verified-release.tgz --offline --ignore-scripts
   ```

   Offline needs existing cache; ignore-scripts excludes uncontrolled lifecycle
   work. If cache is incomplete or a build is required, stop. Do not silently
   remove flags, change registry or acquire blocked dependencies elsewhere.
   Keep TLS verification enabled; platform refusals remain authoritative.
6. Check exit result, installed version, lock/files and all metadata differences.
   Re-run preflight and import-only smoke without plugin activation. CLI may
   reconcile `dsh.profile.bundles`; preserve unrelated entries and review
   unexpected changes. Use package manager, never manual node_modules copying
   or Core patches. A failed command is not proof nothing changed.
7. Report version/checksum/backup and evidence limits. Obtain restart approval,
   then separately verify loaded build and intended behavior.

Rollback needs fresh-state review and narrow restoration of this operation's
changes, never a whole backup over later user edits. This procedure grants no
future-update permission or machine-wide network policy change.
