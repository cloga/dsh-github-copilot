import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compareVersions } from './resolve-verifiable-upstream.mjs'
import { applyCandidate, contractPath, decidePublication, syncedPaths } from './upstream-adapt.mjs'

const repository = 'cloga/dsh-github-copilot'
const branch = 'chore/upstream-dsh-sync'
const sha = /^[a-f0-9]{40}$/u
const checks = ['candidate', 'types', 'test-types', 'build', 'tests', 'tooling', 'smoke', 'pack', 'tarball']
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const listFields = 'url,isCrossRepository'
const publisherEmail = '41898282+github-actions[bot]@users.noreply.github.com'

function gh(...args) {
  return execFileSync('gh', ['pr', ...args, '--repo', repository], { encoding: 'utf8' }).trim()
}

export function validateReport(report) {
  if (!report || !checks.every(key => Object.hasOwn(report, key)) || Object.keys(report).length !== checks.length) {
    throw new Error('Invalid candidate validation report dimensions')
  }
  const required = checks.slice(0, -2)
  if (!required.every(key => Number.isInteger(report[key]) && report[key] >= 0 && report[key] < 125)) return 'error'
  if (required.some(key => report[key] !== 0)) {
    return report.pack === null && report.tarball === null ? 'compatibility-failed' : 'error'
  }
  if (!Number.isInteger(report.pack) || report.pack < 0 || report.pack >= 125) return 'error'
  if (report.pack !== 0) return report.tarball === null ? 'compatibility-failed' : 'error'
  if (!Number.isInteger(report.tarball) || report.tarball < 0 || report.tarball >= 125) return 'error'
  return report.tarball === 0 ? 'passed' : 'compatibility-failed'
}

export function candidateVerdict(report, { base, tree }) {
  if (report.base !== base || report.tree !== tree || report.apply !== 'success'
    || report.install !== 'success' || report.execute !== 'success') return 'error'
  return validateReport(report.checks)
}

export function rollingAction({ open, remote, treeMatches, closedTarget, mergedHead, publisherVersion, target }) {
  if (open || closedTarget) return 'preserve'
  if (treeMatches) return 'recover'
  if (!remote || mergedHead === remote || (publisherVersion && compareVersions(publisherVersion, target) <= 0)) return 'push'
  return 'preserve'
}

function publisherVersionAt(commit, base) {
  const [email, parents, subject, , marker] = git('show', '-s', '--format=%ce%n%P%n%B', commit).split('\n')
  const version = /^Upstream-Adapt-Version: (\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)$/u.exec(marker ?? '')?.[1]
  if (!version || email !== publisherEmail || !sha.test(parents)
    || subject !== `chore: stage DSH ${version} adaptation`
    || git('merge-base', parents, base) !== parents) return null
  const changed = git('diff-tree', '--no-commit-id', '--name-status', '--no-renames', '-r', commit).split('\n').sort()
  if (JSON.stringify(changed) !== JSON.stringify(syncedPaths.map(path => `M\t${path}`).sort())
    || JSON.parse(git('show', `${commit}:package.json`)).engines?.dsh !== version) return null
  return version
}

function replaceSectionBody(body, heading, text) {
  return body.replace(`${heading}\n\n`, `${heading}\n\n${text}\n\n`)
}

function proposalBody(plan, state, reports, packageDiff, runUrl, base, head) {
  const contracts = readJson(contractPath).contracts
  const contract = contracts.at(-1)
  const previousVersion = JSON.parse(git('show', `${base}:package.json`)).engines.dsh
  const previous = JSON.parse(git('show', `${base}:${contractPath}`)).contracts.find(row => row.runtimeVersion === previousVersion)
  const changes = Object.entries(contract.auditedPackages).filter(([name, version]) => previous?.auditedPackages[name] !== version)
  const changedPins = changes.map(([name, version]) => `- \`${name}\`: ${previous?.auditedPackages[name] ?? 'not shared'} -> ${version ?? 'not shared'}`).join('\n')
  const reportText = Object.entries(reports).map(([os, value]) => {
    const problems = checks.filter(stage => value[stage] !== 0)
      .map(stage => `${stage}=${value[stage] === null ? 'not-run' : value[stage]}`)
    return `- ${os}: ${problems.length === 0 ? 'passed' : problems.join(', ')}`
  }).join('\n')
  let body = readFileSync('.github/PULL_REQUEST_TEMPLATE.md', 'utf8').replace(/\r\n/g, '\n')
  const marker = `<!-- upstream-adapt: ${plan.version} -->\n<!-- upstream-adapt-head: ${head} -->\n<!-- upstream-adapt-state: ${state === 'draft' ? 'handoff' : 'ready-for-owner'} -->`
  body = replaceSectionBody(body, '## Summary', `${marker}\n\nTrack official DSH \`${plan.tag}\` at \`${plan.commit}\`.\n`
    + `The official npm tarball matched its published SHA-512. The Windows installer was verified by ${plan.installer.proof === 'feed-sha512' ? 'feed SHA-512 and ' : ''}DeepSeek Authenticode. `
    + `The signed installer advertises ${contract.packageCount} shared packages; ${Object.keys(contract.auditedPackages).length} plugin declarations were audited. `
    + `No installer was executed.\n\nChanged shared packages (${changes.length}):\n\n${changedPins || 'None.'}`)
  body = replaceSectionBody(body, '## Expected vs Actual', `${state === 'ready' ? 'Both platforms passed on the recorded head. This PR remains Draft because the publisher cannot prove exclusive branch writes; a maintainer can verify the head and mark it Ready.' : 'Candidate compatibility checks failed; Layer 2 should repair this Draft.'} [Exact run logs](${runUrl}).\n\n`
    + `${reportText}\n\nContract and lockfile change: \`${contractPath}\`, \`package.json\`, \`pnpm-lock.yaml\`.\n\n`
    + `\`\`\`text\n${packageDiff}\n\`\`\`\n\n`
    + 'Reproduce on the exact candidate head in an authorized runner: '
    + '`pnpm install --frozen-lockfile --ignore-scripts`, `pnpm typecheck`, `pnpm typecheck:tests`, `pnpm build`, '
    + '`pnpm test` with the workflow’s provisional test-name filter, `pnpm verify:package`, '
    + '`pnpm pack --config.ignore-scripts=true --pack-destination artifacts`, and `pnpm verify:tarball -- <packed-tgz>`. '
    + 'Use the failing stage logs for the affected source/test file list; run the ordinary exact-host CI gates before review.')
  body = replaceSectionBody(body, '### Acceptance evidence', 'No live acceptance pilot; see the exact candidate runner logs.')
  body = replaceSectionBody(body, '### Evidence limits', 'No Desktop installation, live model requests, or release qualification. A preparation run is not ordinary PR CI.')
  body = replaceSectionBody(body, '### Iteration evidence', 'Not applicable: no Auto policy changes.')
  body = replaceSectionBody(body, '## Risks and rollback', 'Do not merge this proposal until the exact-host qualification and release metadata have been reviewed. Close the PR without merging to abandon it.')
  return body.replace('- Behavior:', '- Behavior: unchanged')
    .replace('- Details:', '- Details: Candidate pins change host admission only; any user-facing changes belong to the adaptation review.')
    .replace('- Classification:', '- Classification: plugin-update')
    .replace(/(- Classification: plugin-update\n)- Details:/u, '$1- Details: Proposes exact-host dependency and Desktop shared-package admission changes.')
    .replace('Fixes #', 'Refs #558')
}

function remoteRef(name) {
  const value = git('ls-remote', '--refs', 'origin', `refs/heads/${name}`)
  const commit = value.split(/\s+/u)[0]
  if (value && !sha.test(commit)) throw new Error('Invalid remote branch evidence')
  return commit
}

function publish(root) {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REPOSITORY !== repository
    || process.env.GITHUB_REF !== 'refs/heads/main' || !/^[1-9]\d*$/u.test(process.env.GITHUB_RUN_ID ?? '')) {
    throw new Error('Publishing is restricted to the default-branch automation runner')
  }
  const plan = readJson(resolve(root, 'candidate', 'plan.json'))
  if (plan.kind !== 'candidate' || !sha.test(plan.commit) || !/^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/u.test(plan.version)) {
    throw new Error('Invalid staged upstream plan')
  }
  const proof = applyCandidate(resolve(root, 'candidate', 'candidate.patch'))
  const { base, tree } = proof
  if (base !== remoteRef('main')) throw new Error('Default branch advanced; rerun without pushing')
  const reports = Object.fromEntries(['windows', 'linux'].map(os => [os, readJson(resolve(root, os, `${os}.json`))]))
  const [windows, linux] = Object.values(reports).map(report => candidateVerdict(report, proof))
  const state = decidePublication({ staged: true, windows, linux })
  if (state === 'blocked') throw new Error('Missing, mismatched or infrastructure-failed candidate verification; no push')
  if (readJson('package.json').engines?.dsh !== plan.version || readJson(contractPath).contracts?.at(-1)?.targetSourceCommit !== plan.commit) {
    throw new Error('Candidate patch does not match its upstream plan')
  }
  const ref = `refs/heads/${branch}`
  const remote = remoteRef(branch)
  const open = JSON.parse(gh('list', '--base', 'main', '--head', branch, '--state', 'open', '--limit', '10', '--json', listFields))
    .filter(pr => pr.isCrossRepository === false)
  if (open.length > 1) throw new Error('Multiple rolling PRs; refusing to write')
  let treeMatches = false
  let publisherVersion = null
  if (remote) {
    git('fetch', '--no-tags', 'origin', ref)
    if (git('rev-parse', 'FETCH_HEAD') !== remote) throw new Error('Rolling branch advanced while being inspected')
    publisherVersion = publisherVersionAt(remote, base)
    treeMatches = publisherVersion === plan.version && git('rev-parse', `${remote}^{tree}`) === tree
  }
  const title = `Adapt GitHub Copilot for DSH to ${plan.version}`
  const closed = !open.length ? JSON.parse(gh('list', '--base', 'main', '--head', branch, '--state', 'all', '--limit', '10',
    '--json', 'headRefOid,state,body,isCrossRepository')).filter(pr => pr.isCrossRepository === false) : []
  const closedTarget = closed.some(pr => pr.state === 'CLOSED' && pr.body.includes(`<!-- upstream-adapt: ${plan.version} -->`))
  const mergedHead = closed.find(pr => pr.state === 'MERGED' && pr.headRefOid === remote)?.headRefOid
  const action = rollingAction({ open: open[0], remote, treeMatches, closedTarget, mergedHead, publisherVersion, target: plan.version })
  if (action === 'preserve') {
    console.log(open[0]?.url ?? 'Existing branch has unverified ownership; preserved without mutation.')
    return
  }
  const runUrl = `https://github.com/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}`
  const diff = git('diff', '--cached', '--stat', '--', ...syncedPaths)
  let expected = remote
  if (action === 'push') {
    if (base !== remoteRef('main')) throw new Error('Default branch advanced; rerun without pushing')
    git('-c', 'user.name=github-actions[bot]', '-c', `user.email=${publisherEmail}`,
      'commit', '-m', `chore: stage DSH ${plan.version} adaptation`, '-m', `Upstream-Adapt-Version: ${plan.version}`)
    expected = git('rev-parse', 'HEAD')
    git('push', `--force-with-lease=${ref}:${remote}`, 'origin', `HEAD:${ref}`)
  }
  if (remoteRef(branch) !== expected) throw new Error('Rolling branch advanced before PR creation')
  const bodyPath = resolve(root, 'pr-body.md')
  writeFileSync(bodyPath, proposalBody(plan, state, Object.fromEntries(Object.entries(reports)
    .map(([os, report]) => [os, report.checks])), diff, runUrl, base, expected))
  console.log(gh('create', '--head', branch, '--base', 'main', '--title', title, '--body-file', bodyPath, '--draft'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) publish(process.argv[2])
