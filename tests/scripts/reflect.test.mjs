import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { repositoryRoot } from '../../scripts/agent.mjs'
import {
  buildCriticPacket,
  hasValidSkillFrontmatter,
  inspectSkillsAndGuideHealth,
  recommendPromotion,
  recordFriction,
  summarizeFriction,
} from '../../scripts/reflect.mjs'

test('buildCriticPacket extracts isolated diff, important files, and truncation without worker rationale', async () => {
  const root = await mkdtemp(join(tmpdir(), 'copilot-critic-packet-'))
  try {
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })
    git('init', '-q', '-b', 'main')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export const v = 1\n')
    await writeFile(join(root, 'README.md'), 'initial\n')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
    git('checkout', '-qb', 'feat/critic-test')
    await writeFile(join(root, 'src', 'index.ts'), `export const v = 2\n// ${'x'.repeat(2500)}\n`)
    await writeFile(join(root, 'README.md'), 'updated\n')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'feature')

    const packet = await buildCriticPacket({ root, baseRef: 'main', maxDiffBytes: 1024 })
    assert.equal(packet.kind, 'isolated-critic-packet')
    assert.equal(packet.branch, 'feat/critic-test')
    assert.equal(packet.baseRef, 'main')
    assert.deepEqual(packet.changedFiles.sort(), ['README.md', 'src/index.ts'])
    assert.deepEqual(packet.importantFiles, ['src/index.ts'])
    assert.equal(packet.deliveryClassificationHint, 'plugin-update-or-release-check')
    assert.equal(packet.diffTruncated, true)
    assert.ok(Buffer.byteLength(packet.diffExcerpt, 'utf8') <= 1024)
    assert.equal(packet.criticContract.isolatedReadOnlyContext, true)
    assert.equal(packet.criticContract.excludeWorkerRationale, true)
    assert.deepEqual(packet.criticContract.verdictValues, ['PASS', 'BLOCK'])

    // Multi-byte UTF-8 truncation must stay <= maxDiffBytes and never emit replacement chars.
    await writeFile(join(root, 'README.md'), `${'中'.repeat(1000)}\n`)
    git('add', 'README.md')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'utf8')
    const utf8Packet = await buildCriticPacket({ root, baseRef: 'main', maxDiffBytes: 1025 })
    assert.equal(utf8Packet.diffTruncated, true)
    assert.ok(Buffer.byteLength(utf8Packet.diffExcerpt, 'utf8') <= 1025)
    assert.ok(!utf8Packet.diffExcerpt.includes('\uFFFD'))

    // HEAD mode includes staged changes and preserves both rename paths cleanly.
    await writeFile(join(root, 'src', 'staged.ts'), 'export const staged = true\n')
    git('add', 'src/staged.ts')
    git('mv', 'src/index.ts', 'src/moved.ts')
    const headPacket = await buildCriticPacket({ root, baseRef: 'HEAD' })
    assert.ok(headPacket.changedFiles.includes('src/staged.ts'))
    assert.ok(headPacket.changedFiles.includes('src/moved.ts'))
    assert.ok(headPacket.changedFiles.includes('src/index.ts'))
    assert.ok(headPacket.importantFiles.includes('src/staged.ts'))
    assert.ok(headPacket.importantFiles.includes('src/index.ts'))
    assert.ok(headPacket.diffBytes > 0)
    assert.match(headPacket.diffStat, /staged\.ts/)

    // Invalid / flag-like / unresolvable baseRef must throw instead of silently falling back to HEAD.
    await assert.rejects(buildCriticPacket({ root, baseRef: '--no-index' }), /invalid baseRef/)
    await assert.rejects(buildCriticPacket({ root, baseRef: 'main..HEAD' }), /invalid baseRef/)
    await assert.rejects(buildCriticPacket({ root, baseRef: 'origin/nonexistent' }), /could not be resolved/)

    // Committed rename out of src/ must still classify the original src/ path as important in branch-diff mode.
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'rename-and-stage')
    git('mv', 'src/moved.ts', 'moved.md')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'move-out-of-src')
    const movedOutPacket = await buildCriticPacket({ root, baseRef: 'HEAD~1' })
    assert.ok(movedOutPacket.changedFiles.includes('src/moved.ts'))
    assert.ok(movedOutPacket.changedFiles.includes('moved.md'))
    assert.ok(movedOutPacket.importantFiles.includes('src/moved.ts'))
    assert.equal(movedOutPacket.deliveryClassificationHint, 'plugin-update-or-release-check')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('recordFriction enforces external ledger location, secret redaction, and strict schema', async () => {
  const externalDir = await mkdtemp(join(tmpdir(), 'copilot-friction-ledger-'))
  try {
    await assert.rejects(
      recordFriction({
        root: repositoryRoot,
        ledgerPath: join(repositoryRoot, 'tmp-friction.jsonl'),
        category: 'ci-failure',
        summary: 'Must not write inside checkout',
      }),
      /outside the repository checkout/,
    )
    await assert.rejects(
      recordFriction({
        root: repositoryRoot,
        ledgerPath: join(repositoryRoot, '..ledger.jsonl'),
        category: 'ci-failure',
        summary: 'Dot-dot prefix file inside checkout must also be rejected',
      }),
      /outside the repository checkout/,
    )

    const ledgerPath = join(externalDir, 'friction.jsonl')
    for (const secretSummary of [
      'leaked token ghp_1234567890abcdef1234',
      'leaked github_pat_1234567890abcdef',
      'leaked key sk-abcdefghijklmnop1234',
      'Authorization: Bearer abcdefghijklmnopqrstuvwx',
    ]) {
      await assert.rejects(
        recordFriction({
          root: repositoryRoot,
          ledgerPath,
          category: 'local-failure',
          summary: secretSummary,
        }),
        /secret\/token pattern/,
      )
    }

    await assert.rejects(
      recordFriction({ root: repositoryRoot, ledgerPath, category: 'invalid-cat', summary: 'bad' }),
      /invalid category/,
    )

    const saved = await recordFriction({
      root: repositoryRoot,
      ledgerPath,
      category: 'ci-failure',
      task: 'tooling',
      rootCause: 'harness-gap',
      summary: 'Circular ESM import between agent.mjs and verify-agent-contract.mjs',
      resolution: 'Compute repositoryRoot locally in verify-agent-contract.mjs',
      evidence: 'PR #519',
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.recordCount, 1)
    assert.equal(saved.entry.category, 'ci-failure')
    assert.equal(saved.entry.rootCause, 'harness-gap')
  } finally {
    await rm(externalDir, { recursive: true, force: true })
  }
})

test('summarizeFriction clusters friction by promotion funnel, window, and bloat health', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'copilot-reflect-summary-'))
  const fakeRepo = await mkdtemp(join(tmpdir(), 'copilot-reflect-repo-'))
  try {
    await writeFile(join(fakeRepo, 'AGENTS.md'), 'x'.repeat(2048))
    await mkdir(join(fakeRepo, '.github', 'skills', 'valid-skill'), { recursive: true })
    await writeFile(
      join(fakeRepo, '.github', 'skills', 'valid-skill', 'SKILL.md'),
      '---\nname: valid-skill\ndescription: A valid skill.\n---\nBody\n',
    )
    await mkdir(join(fakeRepo, '.github', 'skills', 'broken-skill'), { recursive: true })
    await writeFile(join(fakeRepo, '.github', 'skills', 'broken-skill', 'SKILL.md'), '# Missing frontmatter\n')

    const ledgerPath = join(workDir, 'ledger.jsonl')
    const now = new Date('2026-12-04T12:00:00.000Z')
    const recent1 = '2026-12-03T12:00:00.000Z'
    const recent2 = '2026-12-04T08:00:00.000Z'
    const stale = '2026-11-01T00:00:00.000Z'

    await recordFriction({
      root: fakeRepo, ledgerPath, timestamp: recent1,
      category: 'ci-failure', task: 'tooling', rootCause: 'harness-gap',
      summary: 'Missed release-policy check before push',
    })
    await recordFriction({
      root: fakeRepo, ledgerPath, timestamp: recent2,
      category: 'ci-failure', task: 'tooling', rootCause: 'harness-gap',
      summary: 'Branch version trailed origin/main during CI',
    })
    await recordFriction({
      root: fakeRepo, ledgerPath, timestamp: recent2,
      category: 'repeated-retry', task: 'release', rootCause: 'skill-gap',
      summary: 'Repeated GitHub push rewrite friction',
    })
    await recordFriction({
      root: fakeRepo, ledgerPath, timestamp: recent2,
      category: 'ci-failure', task: 'models', rootCause: 'transient-infra',
      summary: 'Temporary GitHub Actions runner timeout',
    })
    await recordFriction({
      root: fakeRepo, ledgerPath, timestamp: stale,
      category: 'critic-block', task: 'client', rootCause: 'contract-gap',
      summary: 'Stale entry outside 7-day window',
    })

    const summary = await summarizeFriction({
      ledgerPath,
      windowDays: 7,
      now,
      root: fakeRepo,
      agentGuideMaxBytes: 1024,
    })
    assert.equal(summary.totalRecordsInLedger, 5)
    assert.equal(summary.matchedRecords, 4)
    assert.equal(summary.clusters[0].category, 'ci-failure')
    assert.equal(summary.clusters[0].count, 2)
    assert.equal(summary.clusters[0].recommendation.target, 'deterministic-check')

    const skillCluster = summary.clusters.find(item => item.rootCause === 'skill-gap')
    assert.equal(skillCluster.recommendation.target, 'on-demand-skill')

    const infraCluster = summary.clusters.find(item => item.rootCause === 'transient-infra')
    assert.equal(infraCluster.recommendation.target, 'discard')

    assert.equal(summary.health.agentGuideWithinBudget, false)
    assert.equal(summary.health.skills.length, 2)
    assert.ok(summary.pruningSuggestions.some(msg => msg.includes('over 1024-byte ceiling')))
    assert.ok(summary.pruningSuggestions.some(msg => msg.includes('broken-skill/SKILL.md')))

    assert.equal(recommendPromotion({ category: 'user-correction', rootCause: 'unknown', count: 2 }).target, 'user-memory')
    assert.equal(recommendPromotion({ category: 'local-failure', rootCause: 'model-mistake', count: 1 }).target, 'discard')

    const repoHealth = await inspectSkillsAndGuideHealth(repositoryRoot)
    assert.equal(repoHealth.agentGuideWithinBudget, true)
    assert.ok(repoHealth.skills.some(skill => skill.name === 'independent-critic-review' && skill.validFrontmatter))
    assert.ok(repoHealth.skills.some(skill => skill.name === 'harness-reflection' && skill.validFrontmatter))
  } finally {
    await rm(workDir, { recursive: true, force: true })
    await rm(fakeRepo, { recursive: true, force: true })
  }
})

test('agent.mjs reflect CLI supports critic-packet, record, summarize and rejects invalid usage', async () => {
  const externalDir = await mkdtemp(join(tmpdir(), 'copilot-reflect-cli-'))
  try {
    const ledgerPath = join(externalDir, 'cli-ledger.jsonl')
    const rec = spawnSync(process.execPath, [
      'scripts/agent.mjs', 'reflect', 'record',
      '--ledger', ledgerPath,
      '--category', 'critic-block',
      '--task', 'tooling',
      '--root-cause', 'contract-gap',
      '--summary', 'Independent critic caught missing boundary assertion',
      '--json',
    ], { cwd: repositoryRoot, encoding: 'utf8', timeout: 10_000 })
    assert.equal(rec.status, 0, rec.stderr)
    assert.equal(JSON.parse(rec.stdout).ok, true)

    const sum = spawnSync(process.execPath, [
      'scripts/agent.mjs', 'reflect', 'summarize',
      '--ledger', ledgerPath,
      '--window-days', '7',
      '--json',
    ], { cwd: repositoryRoot, encoding: 'utf8', timeout: 10_000 })
    assert.equal(sum.status, 0, sum.stderr)
    const parsedSum = JSON.parse(sum.stdout)
    assert.equal(parsedSum.matchedRecords, 1)
    assert.equal(parsedSum.clusters[0].recommendation.target, 'deterministic-check')

    const packet = spawnSync(process.execPath, [
      'scripts/agent.mjs', 'reflect', 'critic-packet', '--base', 'HEAD', '--json',
    ], { cwd: repositoryRoot, encoding: 'utf8', timeout: 10_000 })
    assert.equal(packet.status, 0, packet.stderr)
    assert.equal(JSON.parse(packet.stdout).kind, 'isolated-critic-packet')

    const bad = spawnSync(process.execPath, [
      'scripts/agent.mjs', 'reflect', 'unknown-sub', '--json',
    ], { cwd: repositoryRoot, encoding: 'utf8', timeout: 10_000 })
    assert.equal(bad.status, 2)
    assert.equal(JSON.parse(bad.stdout).ok, false)

    const unknownFlag = spawnSync(process.execPath, [
      'scripts/agent.mjs', 'reflect', 'record',
      '--ledger', ledgerPath, '--category', 'ci-failure', '--rootCause', 'harness-gap', '--summary', 'typo', '--json',
    ], { cwd: repositoryRoot, encoding: 'utf8', timeout: 10_000 })
    assert.equal(unknownFlag.status, 2)
    assert.match(JSON.parse(unknownFlag.stdout).error, /unknown flag --rootCause/)

    const emptyWindow = spawnSync(process.execPath, [
      'scripts/agent.mjs', 'reflect', 'summarize',
      '--ledger', ledgerPath, '--window-days', '', '--json',
    ], { cwd: repositoryRoot, encoding: 'utf8', timeout: 10_000 })
    assert.equal(emptyWindow.status, 2)
    assert.match(JSON.parse(emptyWindow.stdout).error, /--window-days must be a non-negative integer/)

    assert.equal(hasValidSkillFrontmatter('---\ndescription: Reversed order\nname: ok-skill\n---\nBody\n'), true)
    assert.equal(hasValidSkillFrontmatter('---\nname: missing-desc\n---\nBody has description: fake\n---\n'), false)
  } finally {
    await rm(externalDir, { recursive: true, force: true })
  }
})
