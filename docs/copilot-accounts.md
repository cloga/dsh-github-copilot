# Copilot accounts

## Delivery status

This document records the approved requirements and implementation design for
issues #297 and #305, including the later explicit native account-switch
exception (#474). Native switching is profile-wide; managed-route Session
selection remains separate. This is not a release receipt or a claim of current
installation/runtime state; publication, installation and loaded state require
separate evidence.

> Current production does not register the `github-copilot-preview` model
> provider. Session-specific account and continuation controls described below
> applied to that retired route, not native requests. Native account switching
> is profile-wide; stored settings and histories are not migrated.

## Requirements

### GitHub login environments (#424)

Originally introduced for DSH `0.2.1-alpha.5`, **Login environment** appears
in the existing Models account controls. Choose **GitHub.com**
or **GitHub Enterprise Cloud (GHE.com)** before Add/Reauthorize. Enter a
single-label data-residency tenant such as `company.ghe.com`; an HTTPS origin
with an optional trailing slash is also accepted and normalized locally.
Ports, credentials, paths, queries, fragments, nested subdomains, IP addresses,
Unicode host spellings and arbitrary domains are rejected before login.
The environment choice is an unsaved login draft, not the global account selector.
For reauthorization, choose the saved account's original host; changing hosts
requires Add, never overwriting the existing record.

The exact published pi-ai `1.3.0` flow owns the device code exchange,
`https://api.<tenant>.ghe.com/copilot_internal/v2/token`, native model permissions
and refresh. The plugin answers only its known Enterprise-domain prompt.
Device verification must be exactly `https://<selected-host>/login/device`
before a link is shown or token polling continues. Identity uses
`https://api.<selected-host>/user` with `redirect: 'error'`, bounded response
parsing and existing cancellation/credential fences. Numeric GitHub user IDs
are unique only within a host. Reauthorization preserves both host and ID;
duplicate checks compare both. Verified GHE names display their tenant in
Models, Credits and bounded historical Account evidence. Legacy evidence with
no host remains GitHub.com; no historical or credential migration is performed.

Managed discovery and requests still resolve the captured account through native
`Models.getAuth()` and the existing published adapter. Endpoint validation uses
the native OAuth-derived endpoint, never a hand-built model transport or a
model-name routing rule. Unsupported stored hosts are rejected before native
refresh; changing account/host invalidates the existing proof as before.

**Native OAuth redirect control is unavailable** in pi-ai `1.3.0`: its OAuth
implementation uses global Fetch and exposes no request-Fetch/redirect option in
the published login/refresh contracts. This plugin does not patch global Fetch,
replace the flow, or claim OAuth redirect rejection. Its own identity request
rejects redirects and network errors fail closed without account fallback or
an added retry. Synthetic flow/endpoint tests are not live tenant acceptance.

**GitHub Enterprise Server (GHES) is unsupported.** The pinned flow constructs
`api.<domain>` token URLs and does not establish GHES REST/OAuth/Copilot parity;
arbitrary server hosts retain `COPILOT_ACCOUNTS_ENTERPRISE_UNSUPPORTED`.
Enterprise billing quota retains `COPILOT_USAGE_ENTERPRISE_UNSUPPORTED`; account
login/model availability is not quota support. Publication, profile installation,
loaded Host state and live enterprise permissions remain separate.

### Native OAuth refresh and dispatched requests (#385)

In 0.4.0, every matching credential notification aborts managed wires, including
normal native refresh by another same-account request. Upgrade to 0.4.1 for the
narrow plugin-owned refresh exception. This is synthetic regression evidence,
not attribution of a particular live error to refresh.

Versions through 0.4.2-alpha.13 keyed refresh evidence by a traced credentials
service face. Official rc.2 Cordis returns distinct faces on repeated reads,
so even certified refresh notifications could be classified as unknown source.
The plugin now correlates by the published `symbols.original` service identity,
while executing credential operations through the traced face. Real Service
regressions exercise distinct contexts, isolated services, duplicate/missing/
delayed notifications and failed/mismatched commits. This repairs qualification,
not proof that a particular historical notification was a token refresh.

Local diagnostics no longer records credential-change observations. Unknown
notification source still fails the existing qualification and revokes work.

Only a genuine native refresh through the plugin's public credential-store bridge
may qualify: normalized account grant, model entitlements and official
OAuth-derived endpoint must remain unchanged. Its exact returned object is
consumed once inside the serialized `modifyRecord` callback. Exactly one
synchronous record notification and matching returned committed grant confirm
the write. No refresh-wide timing flag or unchanged-token heuristic is used.
Failed, duplicated, delayed, unknown or externally produced notifications remain
revocation; Core's separately owned canonical adapter has no provenance seam
through this bridge and remains fail-closed.

The exception retains only HTTP streams already dispatched through the native
adapter's public Fetch seam, including concurrent streams for the same frozen
account. Metadata, prepared leases, search/recovery proof and retry snapshots are
still invalidated immediately. A new step/request must resolve fresh native auth
and validate current account metadata. An old prepared request cannot dispatch
after renewal; an already-dispatched request cannot use its old lease to make a
second physical HTTP attempt after renewal. Core retains retry/transaction
ownership; this plugin adds no resend or automatic retry. Account default changes
do not redirect frozen requests; each account's record remains isolated.

Account/endpoint/permission replacement, record removal, read/commit failure,
caller cancellation and disposal still revoke. Supplier expired-token rejection
and network failures can still terminate the original request; preserving a local
stream does not prove supplier acceptance. Identity/quota presentation caches
continue to invalidate on every notification, not reuse old credentials.

### Selector switching and account-bound turns (#344)

A confirmed profile-global switch updates the selector and applies its grant
to the native canonical credential slot. Native Agent-turn leases block the
switch until those turns settle; direct provider calls outside observable Agent
turn lifecycle cannot be fenced by the plugin. Explicit account-bound managed
turn leases may continue during switch preflight and CAS with their frozen
account. A new turn still captures its account once at admission and does not
adopt a later selector. All requests remain blocked during credential
authorization/removal/sign-out. Pinned records cannot be reauthorized or
removed until their leases end. Cancellation, route eligibility, credential
validity and account-model checks remain independent. This is not an automatic
retry or permission to redirect an existing turn. Deferred native fixtures
exercise supported protocols while the selector operation is pending, not
just after it settles.

### Global switch responsiveness (#342)

Models first reads metadata-only `get()` and separately hydrates display names
with nonforcing `ensureIdentity()`. Slow inactive-name queries do not hold the
Switch control. Unknown names remain unknown; route/activity/membership evidence
still gates controls and the Host independently verifies any requested switch.
An identity hydration result captured before a mutation or actual Remote/
authorization/credential lifecycle replacement cannot overwrite newer state.
Parent callback identity changes alone do not recreate the account lifetime.

The Host overlaps fresh identity and available-model preflight under one
60-second operation signal. It never replaces fresh verification with the
ten-minute display cache. Both must finish successfully before selector CAS;
identity key, membership, route/activity, canonical authorization and revision
checks remain, including post-commit confirmation. A failed branch aborts the
other and drains both before releasing the mutation fence, without automatic
retry or another account fallback. The strict save result updates the account
card; parent status refresh remains separate. This reduces a serial preflight
critical path to overlapping work, not zero network latency or proven live
timing. Synthetic deferred tests establish ordering, not production speed.

- Keep multiple independently authorized GitHub Copilot accounts in one DSH
  profile. Models retains the global default. Sessions without an override
  inherit that default at each new turn; explicit Session choices take priority.
- Models manages authorization, reauthorization/removal and the global default.
  The managed-route Credits compact no-search dropdown applies to this Session's
  subsequent turns; it does not add accounts. No standalone
  composer selector, one-turn override or DSH application identity replacement.
- Persist OAuth grants through the existing DSH credentials service. Use
  official pi-ai login, refresh and transport, not a separate credential store,
  second wire or Core edits. Only the explicit confirmed native switch projects
  a selected grant to canonical and preserves the replaced grant as described below.
- The existing `llm-pi-ai/github-copilot` record is the compatibility account
  when no active account is stored. Newly added accounts are directly authorized
  into plugin-owned records; no automatic credential migration occurs.
- Changing the account must not change Session histories, selected models,
  future global defaults, model exclusions or billing/Usage records. A selected
  model unavailable to the new account fails explicitly, without substitution.
- Freeze an admitted turn's account before Auto assessment. Later Session/global
  choices do not redirect its steps, native retries or hosted search. Block
  reauthorization/removal of its pinned record until native turn end/disposal.
  Never cancel a running answer automatically. Explain that encrypted historical replay can be
  account-bound; do not silently remove replay or replay a message.
- No automatic fallback to another account on quota exhaustion, authorization
  failure, missing records or invalid settings.

## Public API evidence

Official DSH `0.2.0-rc.2`, commit
`639ed015397290b3745d163aafe02ffee4aa3f84`, exposes
`PiAiAdapterOptions.auth.credentials`. Its adapter source was compared
byte-for-byte with that commit. DSH `authorization.registerFlow()` registers a
flow per credential key; `credentials.modifyRecord()` serializes mutations.

Published pi-ai `0.87.1` accepts a public `CredentialStore` in `createModels()`.
`Models.login()` persists directly through that store. `Models.getAuth()`
refreshes OAuth under its serialized mutation; each account can supply an
independent store binding without changing provider IDs or model IDs.

An isolated experiment with unchanged pi-ai and synthetic in-memory stores
verified independent native login, no refresh for valid tokens, parallel
account-local refresh, captured-store stability after selection changes,
preservation after refresh failure, and independent logout. All HTTP was
mocked. This is SDK composition evidence, not live OAuth, DSH durable storage,
native gateway or model-call proof.

GitHub's authenticated `GET /user` returns the identity corresponding to the
GitHub authorization token. The current native OAuth requests `read:user`.
Its `refresh` field holds that GitHub token; the short-lived `access` field
holds a different Copilot request token. Never exchange their purposes.

The Copilot SDK `account.getQuota` contract at commit
`ef04633cc84e4ba8e79888a39259ca276f5de732` returns quota snapshots and accepts
an account selection identifier or GitHub token. It is an experimental
SDK/runtime RPC, not a pi-ai API or proof of cross-application AI credits.
This feature does not introduce another CLI runtime to obtain quota.

## Ownership extension

The user explicitly approved this limited extension of the previous
single-record policy:

- The native provider retains OAuth refresh and request ownership. Only a
  user-confirmed profile-global switch may apply the selected normalized grant
  to the canonical record through DSH's public serialized credential API.
- The plugin may own additional `github-copilot/account-<opaque-id>` records,
  obtained by official OAuth writing directly into the target record.
- All records use the existing DSH credentials service and documented grant
  normalization. No credentials enter Settings, Client, Remotes, logs or docs.
- Official pi-ai remains the OAuth and refresh implementation owner. The plugin
  owns only account addressing, selection, lifecycle and safe presentation.
- Apart from that explicit switch, this does not authorize credential copying,
  Core changes, ambient credential discovery, copied upstream catalogs or a
  second general transport adapter.

## Account binding and persistence

Settings contain an opaque global active account identifier, written with a
path-level compare-and-swap in the existing `github-copilot` namespace. An
absent selector means the canonical compatibility account. An invalid selector
or missing selected record is an error, not permission to use canonical.
There is no persisted membership list: native `credentials.listRecords()`
enumerates record keys and kinds, while public identity stays in bounded
Host-memory cache. No usernames, grants or auxiliary account list are stored
in Settings. Hidden volatile `sessionAccounts` additionally persists bounded
`{sessionId, accountId}` overrides, changed through a separate path-level CAS.
Selecting the same account as the default is still an explicit override.
Choosing **Follow global default** removes only this Session's row.

A request captures an immutable account identifier, record key and selection
ownership. Its `CredentialStore.read/modify/delete` methods all refer to that
record. A mutable active-account lookup inside each store method is forbidden:
an A refresh must never commit into B after a switch.

Account identity uses GitHub host plus stable numeric user ID for duplicate
detection, not usernames or token strings. Identity reads are bounded,
Host-only, redirect-refusing and cancellation-aware. Normalize only required
public identity fields, discard unrelated `/user` fields, and reject results
whose credential/selection evidence changed during the read.
Host normalization and strict Remote decoding share the same bounded login
pattern. It accepts ordinary names and GitHub.com Enterprise Managed User names
with underscore-separated shortcodes, including setup admin names. This is not
support for a custom enterprise OAuth host; `enterpriseUrl` remains unsupported.
See [GitHub's official username rules](https://docs.github.com/en/enterprise-cloud@latest/admin/managing-iam/iam-configuration-reference/username-considerations-for-external-authentication).

Token refresh remains lazy. Inactive accounts need not hold fresh Copilot
tokens. Refresh uses native `Models.getAuth()` and the corresponding DSH record
mutation. Failure preserves the account's stored grant and does not affect
other records. Reauthorization targets the same account slot and must detect
unexpected identity replacement before activating it.

## Add and switch transactions

Adding an account runs native OAuth in an independent slot. It does not
overwrite or change the active account. Identity and model metadata validation
must complete before the new slot can be selected. Partial authorization is
reported truthfully and can be retried or explicitly removed.

The Models card keeps the GitHub verification link, selectable manual URL,
one-time authorization code, copy action and cancellation together while
device authorization is pending. A confirmed OAuth completion is followed by
a separately reported identity-and-model verification phase; neither phase
changes the global default. The Host's operation state, not a Client guess,
proves when that verification phase begins. Normal pending authorization is
progress, not a terminal busy error; technical diagnostics remain available in
a collapsed disclosure. Unknown blockers are not replaced with a speculative
list. **Refresh account information** remains an identity refresh only and
does not complete or cancel authorization.

Switching has a preparation phase and a commit phase:

Route eligibility reads official rc.2 SettingsForms through redacted
`describe()` values and revision-bearing namespaces; it does not require the
retired `get()` method. Missing or malformed configuration still means
incomplete evidence, not an absent native route. The legacy reader remains
available for retained compatibility fixtures. Account persistence acceptance
uses real SettingsForms and the production route diagnostic, without an
eligibility override.

1. Capture the selector revision and verify the configured native route and complete route/activity evidence.
2. Validate target identity, refresh authorization as needed and check account
   model metadata without publishing it as the active account.
3. Hold an admission fence against native Agent turns, authorization and other
   account mutations. Existing account-pinned managed turns may continue.
4. Preserve a different canonical grant before replacing it, then write the
   target grant through DSH's serialized credential API and CAS the selector.
5. Read back both canonical credentials and Settings; report uncertainty if
   either commit cannot be proven. Model/history/default selection is unchanged.

`COPILOT_ACCOUNTS_BUSY` is transient: each account status read reevaluates
current managed Agent activity, operation leases and authorization. A rejected
switch must not remain busy after that work settles. Reading status does not
refresh credentials or retry the rejected switch. In Models, use **Refresh
account information** after work ends to update the mounted view. With only
one saved account, first use **Add GitHub account**; a **Switch** control is
shown only for another saved account. No running work is cancelled for this.

Failed preparation leaves the old selector unchanged. A committed selector
followed by failed readback is reported as uncertain, never successful and
never automatically rolled back. Cross-process/external mutations are guarded
by revisions and evidence checks; an in-process fence is not a cross-namespace
or cross-process transaction guarantee.

Operations include model preparation, Auto assessment, model discovery,
native auth refresh, managed answer streams and hosted search. Release leases
on completion, failure, cancellation and disposal. Switching never terminates
native retries, rewrites native retry policy or manufactures Usage.
An abandoned signal-free prepared call has no public completion/cancellation
evidence; it conservatively retains its account mutation barrier until disposal.
Changing the global default can still proceed without redirecting that call.
A guessed idle timeout must not permit reauthorization/removal of its account.

## Route compatibility

The user-approved native switch (#474) applies the selected saved grant to
DSH's existing canonical `llm-pi-ai/github-copilot` record through the public
credentials service. The native provider continues to own OAuth refresh and
request transport; the plugin does not intercept its store, patch Core or
register another provider for switching. Switching is profile-wide and affects
future native requests. Observable native Agent turns keep their admitted
credentials and block a switch until they settle; direct provider calls outside
that lifecycle cannot be fenced by the plugin. Before replacing a different
canonical grant, preserve it as a plugin-owned saved account unless the
previously selected account already owns that exact grant. If the bounded
account limit prevents preservation, refuse the switch. Later switches refresh
the previously active saved record from canonical before replacing the
canonical grant.

The switch is fenced against native Chat turns, authorization, other account
mutations, and Settings revision changes. Credential writes use the DSH
serialized `modifyRecord` path with exact grant readback. A failed Settings
commit rolls back only if the canonical record still equals the grant written
by that attempt; otherwise retain the recoverable records and report an
uncertain commit. A selector/canonical mismatch after upgrade or an external
native sign-in is shown explicitly and requires a user-selected recovery; no
automatic credential or Settings migration occurs. Both `ensureIdentity()` and
`refreshIdentity()` read back the active global `accountView()` so hydrated
account names preserve `COPILOT_ACCOUNTS_NATIVE_CREDENTIAL_MISMATCH`, keep the
`Apply selected account to native` recovery control visible, and filter
duplicate `canonical` entries when matched (#540). The compact Models header
surfaces an explicit mismatch diagnostic instead of a generic sign-in failure,
and confirming a switch or recovery automatically re-checks native model sync
readiness.

The production package no longer registers the `github-copilot-preview` model
route; references to that route elsewhere in this document describe historical
behavior and do not authorize a second provider. Session account overrides are
separate plugin-owned behavior and are not the mechanism for native account
switching. Native quota and optional native hosted search continue to use only
the canonical credential, which after a confirmed switch contains the selected
account's grant. No account identity is inferred for a native
credential/endpoint override.

Any migration uses the existing separately approved, explicit configuration
workflow. Enabling accounts does not remove native profiles, rewrite stored
Sessions or silently migrate their route IDs.

Native sign-out deletes only the canonical credential record; it does not
delete the selected plugin-owned account slot or change the selector. If the
selector is noncanonical, the view reports a canonical/selector mismatch and
requires explicit reapplication before native requests use that saved account.
With a configured native route and no conflicting admitted activity, Models
permits an explicit switch to a stored valid account or Add into an inactive
slot. A missing selected slot remains an error even when `switchable` is true
for recovery. Existing Sign in never recreates a missing plugin slot with an
unverified replacement identity; use Add then Switch.

### Uninstall boundary

Disposal removes only plugin-owned registrations. The last explicitly applied
grant remains in the native canonical credential record, so bare native Copilot
continues using that account after uninstall. Provider configuration, native
model selection and history remain unchanged. The synthetic published-adapter
regression exercises native calls before mounting, across a confirmed A/B
credential switch and after disposal. It is not live Desktop or supplier
acceptance.

Removing the plugin does not convert plugin-only model selections. Explicitly
select a native model for affected Sessions/defaults before uninstalling.
Likewise, a selected `web.searchProvider=github-copilot-hosted` remains stored
after its backend is unregistered. Pinned Core
[`38a6a5c` Web regression](https://github.com/deepseek-ai/deepseek-harness/blob/38a6a5c/packages/web/web/tests/web.spec.ts#L156-L159)
returns `WEB_PROVIDER_CONFIGURED_MISSING` for a missing configured backend;
it does not fall back automatically. Select another available native Web backend
before removal. Native route preservation is not a promise that plugin search
or additional-account features survive uninstall.

Uninstall does not sign out or remove saved authorizations. Explicit sign-out or
removal of the original canonical account remains a separate credential mutation,
not an uninstall cleanup action.

## Presentation and quota

Models shows current identity and available accounts, Add, Switch and explicit
authorization recovery. Switch confirmation describes profile-wide impact and
history/replay risks. Activity and route blockers remain visible.

![Models account controls at a mobile viewport](./images/copilot-accounts.png)

![Read-only identity in Credits details](./images/copilot-accounts-credits.png)

These images render the actual candidate components with synthetic accounts
and quota in an isolated browser. They are not real authorization, supplier
availability or loaded Desktop evidence.

The separate `githubCopilotAccounts` namespace exposes `get`, `ensureIdentity`,
`refreshIdentity`, `add`, `cancel`, `switchAccount`, `reauthorize` and
`removeAccount`. Existing Remote descriptors are retained. The removal method
cannot be named `remove`: official rc.2 reserves that inherited service name
and rejects the entire Client contribution.

The historical Credits Session-account switch and **Visible-history
continuation** controls applied only to the managed route. They are not
available for native model calls. Use Models account management for explicit
profile-wide native switches. The old new-Session continuation default is no
longer shown in Models; existing Session and default settings are not rewritten.
The [composer capture](./images/copilot-session-continuation.png) and
[continuation contract](./session-continuation.md) document the retired route's
behavior, not native-route parity.

Completed native and managed turns have a compact **Account** disclosure
alongside native Usage actions through the public assistant-actions slot. This
is request-account evidence, not billing attribution or a subagent account rollup.
It freezes a verified cached identity at admission. Missing identity starts one
nonforcing, bounded lookup for the exact admitted account without delaying model
delivery. A successful lookup may fill missing identity only while that same
turn/signal remains active and uncancelled, retaining the first verified name.
Native turns use the profile-wide canonical credential, not plugin Session-account
overrides. Native evidence additionally requires the public native adapter and
configuration proof, a canonical OAuth grant, and a match with the selected
account. A credential change before qualification and delivery, an unproven
route, or an account mismatch leaves the evidence unknown. Qualification does
not delay the model stream. The `llm/stream` attribution observer prepends ahead
of protocol-bridge dispatch so both native `llm-pi-ai` and protocol-bridged
`github-copilot` turns (such as `gemini-4-neon` on `openai-completions` under
an `openai-responses` route) record Account evidence on first real stream chunk
delivery (#547). Account-only model membership includes explicitly
configured native IDs even when the native catalog lacks their protocol; an
empty configured list uses the proven native catalog. This does not qualify
those IDs for reviewer or search protocols or prove model capability.
Account execution evidence is created only after an
ordinary AgentLoop chunk for the same Session and signal, not selection,
discovery, preparation or auxiliary calls; it is not proof of supplier execution.
Native evidence does not change managed Session-account admission. Late lookups
never backfill completed turns. Host memory retains at
most 64 Sessions and 128 turns per Session. Restart, cold history, eviction or a
request with no native delivery is unknown. Failed reads are distinct from
unknown evidence; Retry rereads the same turn without inference. Official rc.2
has no ignorable account-history event seam: no new durable event is emitted.
Only a login captured for that turn is shown; otherwise identity is explicitly
unavailable, never inferred from current settings or today's account selector.
Credits selector labels unknown original/saved authorizations without exposing
opaque record identifiers; these presentation labels do not fetch identity or
change account selection.

Identity and quota have separate error states but must share account evidence.
Models account mutations invalidate mounted Credits presentation before the
request and reject late responses. A data-free plugin-owned notification causes
a fresh read after settlement; it does not cancel native work or broadcast
identity, grants or quota between surfaces. Failed reads never restore the
previous username as current.
Missing quota is not zero; pooled, stale, request-based and credit-based
snapshots retain their distinct meanings. Do not claim cross-app aggregation
or relabel request counts as AI credits.

Visible Models and Credits surfaces ensure identity on mount, visibility return
and their sixty-second display cadence. `get` and `viewForAccount` remain
metadata-only. Nonforcing ensure reuses a fresh ten-minute identity, joins
same-account in-flight work and observes a thirty-second failure cooldown;
explicit **Refresh account information** bypasses cooldown but joins active
work. There is no render-driven request loop or background polling after
unmount. Credential changes revoke identity and pending work; cancelled or
unverified identity is never shown as current. Verified display names remain in
the bounded Host cache beyond the ten-minute revalidation interval; freshness
expiry alone never replaces an inactive account name with unknown. Names are
display metadata, not authorization/model-access proof, and are not persisted
across Host restarts. Models and Session Credits ensure missing configured
account names through the same per-account lookup without activating those
accounts. Membership limits bound the parallel lookups and each retains its
timeout/single flight/cooldown. Credential invalidation and failed verification
still clear names. Session ensure retains explicit
Agent lookup and rechecks account selection before returning.

Quota settles independently of identity renewal only after account-coherent
metadata checks. Identity failures cannot turn account quota into zero or
discard an otherwise valid same-account reading. Sanitized diagnostics separate
timeout, certificate, network, auth rejection, rate limiting and other HTTP
failures; no raw response/error text or credentials enter the Remote. These
diagnostics do not establish the cause of earlier screenshots or prove live
supplier health. Account switching, duplicate checks and reauthorization still
require fresh authenticated identity validation, not the presentation cache.

The Models account-management and add-account controls bound each Client metadata
or identity read to fifteen seconds. A stalled read becomes an explicit read
failure, not an indefinitely pending Checking state; initial metadata failure
offers a metadata-only Retry. Late results cannot overwrite a later read, and
unmount removes the presentation deadline. This does not cancel Host work,
retry automatically or prove the cause of a previous transport failure.
Add, cancel, switch, reauthorize and remove mutations retain their existing
settlement and mutation fences; a read deadline never unlocks a pending mutation.

### Native turn account evidence continuity (#549)

Completed native and protocol-bridged `github-copilot` turns retain bounded
Host-lifetime `Account` evidence when a real ordinary native stream chunk is
delivered before `turn/end`. If a fast turn ends while its already-started
qualification or verified same-account OAuth access-token refresh check is still
settling, Host releases the active turn lease on schedule while allowing that
bounded in-flight check to finish recording the delivered turn; `turn()` awaits
that in-flight settlement before returning `unknown`. Unverified or non-delivered
turns, aborts, disposals, route changes, and actual account/host/entitlement
changes remain fail-closed (`unknown`). Admission captures already-cached
account identity synchronously so a mid-turn token refresh cannot clear `@login`
before delivery, and multi-step native turns track all admitted step models.

## Acceptance gates

- Native public authorization and credentials services: independent writes,
  cancellation, restart persistence, per-record serialization and strict grant
  JSON. No changes to the official fixture implementation.
- Both public gateways and strict Client codecs: no credential fields, stable
  descriptor identities, bounded arguments and visible errors.
- Exact published native adapter: correct account auth on all supported
  protocols; account-local refresh and failure; no ambient fallback.
- Races: A refresh versus B selection, admission versus switch, external record
  replacement, settings conflicts, disposal and late identity/quota responses.
- Behavior: absent-selector compatibility, missing-selector fail-closed,
  duplicate identity, same-account renewal, missing managed-route blocker, selected
  model missing, revoked permissions and account-bound replay.
- UI: Models global-default management, Session switching only inside Credits,
  global inheritance/explicit same-value override, frozen running turns,
  historical Account/unknown/read-error distinctions, dark/light/mobile,
  keyboard interaction, loading/error states and no overlapping controllers.
- No native Usage filtering, history edits, default selection changes or
  automatic model/account substitution.
- Full current rc.2 Windows/Linux CI, package and tarball gates, reviewed merge,
  immutable GitHub Release and same-byte npm publication before claiming
  delivery. Installation and restart need separate authorization.

## Current evidence and limits

Focused native adapter and gateway tests use unchanged rc.2 public APIs and
synthetic credentials/HTTP. They exercise Responses, Chat Completions and
Anthropic account dispatch, immutable refresh bindings, strict gateway
reachability, target CAS, admission and same-identity renewal.

The temporary-profile persistence fixture uses native `LocalCredentialProvider`,
profile boot/Loader, ConfigEditor, SettingsForms CAS, authorization and SDK.
Independent grants and the selector survive disposal/reopen; stale CAS does
not replace the config fiber; account A refresh never writes B. It injects
model preflight, and mocks identity/provider
HTTP. It is not full production lifecycle or live OAuth qualification.

The local frozen install and full gate are blocked by HTTP 404s for unchanged
official rc.2 dependencies from the configured enterprise mirror. No package
versions, registry policy or Core artifacts were substituted. The complete
required Windows/Linux CI matrix remains the release gate; focused tests,
synthetic UI and persistence do not replace it or prove live model success.
