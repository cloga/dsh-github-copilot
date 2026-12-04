import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isImportantFile } from './release-policy.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const AGENT_GUIDE_MAX_BYTES = 102_400
export const MAX_LEDGER_RECORDS = 512
export const MAX_SUMMARY_CHARS = 300
export const MAX_RESOLUTION_CHARS = 400
export const MAX_EVIDENCE_CHARS = 200
export const DEFAULT_MAX_DIFF_BYTES = 65_536

export const FRICTION_CATEGORIES = Object.freeze([
  'user-correction',
  'ci-failure',
  'local-failure',
  'critic-block',
  'repeated-retry',
  'contract-drift',
])

export const ROOT_CAUSES = Object.freeze([
  'harness-gap',
  'skill-gap',
  'contract-gap',
  'model-mistake',
  'transient-infra',
  'unknown',
])

const SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9_]{10,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{10,}\b/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /-----BEGIN [A-Z ]+PRIVATE KEY-----/,
]

function assertSafeText(value, field, maxLen, { required = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`Reflection: ${field} is required.`)
    return null
  }
  if (typeof value !== 'string') throw new Error(`Reflection: ${field} must be a string.`)
  const normalized = value.replace(/\r?\n/g, ' ').trim()
  if (required && normalized.length === 0) throw new Error(`Reflection: ${field} must be non-empty.`)
  if (normalized.length > maxLen) throw new Error(`Reflection: ${field} exceeds ${maxLen} characters.`)
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(normalized)) {
      throw new Error(`Reflection: ${field} matches a secret/token pattern and was rejected.`)
    }
  }
  return normalized
}

function isPathInsideRoot(targetPath, root) {
  const rel = relative(resolve(root), resolve(targetPath))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export function hasValidSkillFrontmatter(text) {
  if (typeof text !== 'string') return false
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) return false
  const block = match[1]
  return /^name:\s*\S+/m.test(block) && /^description:\s*\S+/m.test(block)
}

function truncateUtf8Bytes(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return { excerpt: text, truncated: false }
  let end = maxBytes
  // Step backward past UTF-8 continuation bytes (10xxxxxx) to find the last codepoint start.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  if (end < maxBytes) {
    // Check whether the lead byte at `end` starts a multi-byte sequence that overflows maxBytes.
    const lead = buf[end]
    let seqLen = 1
    if ((lead & 0xe0) === 0xc0) seqLen = 2
    else if ((lead & 0xf0) === 0xe0) seqLen = 3
    else if ((lead & 0xf8) === 0xf0) seqLen = 4
    if (end + seqLen <= maxBytes) end += seqLen
  } else if (end > 0) {
    // buf[maxBytes] starts a new character, so buf[0..maxBytes) ends on a complete codepoint.
    const prev = end - 1
    let start = prev
    while (start > 0 && (buf[start] & 0xc0) === 0x80) start -= 1
    const lead = buf[start]
    let seqLen = 1
    if ((lead & 0xe0) === 0xc0) seqLen = 2
    else if ((lead & 0xf0) === 0xe0) seqLen = 3
    else if ((lead & 0xf8) === 0xf0) seqLen = 4
    if (start + seqLen > maxBytes) end = start
  }
  return { excerpt: buf.subarray(0, end).toString('utf8'), truncated: true }
}

function parsePorcelainStatusPaths(rawStatus) {
  const tokens = rawStatus.split('\0')
  const paths = []
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry) continue
    const x = entry[0]
    const y = entry[1]
    paths.push(entry.slice(3))
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1
      if (tokens[i]) paths.push(tokens[i])
    }
  }
  return paths
}

function assertExternalLedgerPath(ledgerPath, root) {
  if (typeof ledgerPath !== 'string' || ledgerPath.trim().length === 0) {
    throw new Error('Reflection: --ledger FILE is required.')
  }
  const resolved = resolve(ledgerPath)
  if (isPathInsideRoot(resolved, root)) {
    throw new Error('Reflection: ledger path must stay outside the repository checkout (use a session artifact or temp directory).')
  }
  return resolved
}

function runGit(root, args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 4 * 1024 * 1024,
  })
}

/**
 * Build a clean, read-only, bounded review packet for an isolated Critic subagent.
 * Intentionally excludes worker reasoning/conversation history so review stays independent.
 */
export async function buildCriticPacket({
  root = repositoryRoot,
  baseRef = 'origin/main',
  maxDiffBytes = DEFAULT_MAX_DIFF_BYTES,
} = {}) {
  if (!Number.isInteger(maxDiffBytes) || maxDiffBytes < 1024 || maxDiffBytes > 262_144) {
    throw new Error('Reflection: maxDiffBytes must be an integer between 1024 and 262144.')
  }
  if (typeof baseRef !== 'string' || !/^(?!-)(?!.*\.\.)[A-Za-z0-9._/@^~-]+$/.test(baseRef)) {
    throw new Error('Reflection: invalid baseRef.')
  }
  const branch = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
  const head = runGit(root, ['rev-parse', 'HEAD']).trim()
  try {
    runGit(root, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`])
  } catch {
    throw new Error(`Reflection: baseRef ${JSON.stringify(baseRef)} could not be resolved to a commit.`)
  }
  const resolvedBase = baseRef
  const changedFilesRaw = resolvedBase === 'HEAD'
    ? parsePorcelainStatusPaths(runGit(root, ['status', '--porcelain=v1', '-z']))
    : runGit(root, ['diff', '--name-only', '-z', '--no-renames', '--end-of-options', `${resolvedBase}...HEAD`])
      .split('\0')
      .filter(Boolean)
  const changedFiles = [...new Set(changedFilesRaw.map(file => file.replaceAll('\\', '/')))]
  const importantFiles = changedFiles.filter(file => isImportantFile(file))
  const diffStat = resolvedBase === 'HEAD'
    ? runGit(root, ['diff', '--stat', 'HEAD']).trim()
    : runGit(root, ['diff', '--stat', '--end-of-options', `${resolvedBase}...HEAD`]).trim()
  const rawDiff = resolvedBase === 'HEAD'
    ? runGit(root, ['diff', '--unified=3', 'HEAD'])
    : runGit(root, ['diff', '--unified=3', '--end-of-options', `${resolvedBase}...HEAD`])
  const diffBytes = Buffer.byteLength(rawDiff, 'utf8')
  const { excerpt: diffExcerpt, truncated: diffTruncated } = truncateUtf8Bytes(rawDiff, maxDiffBytes)
  return {
    schemaVersion: 1,
    kind: 'isolated-critic-packet',
    branch,
    head,
    baseRef: resolvedBase,
    changedFiles,
    importantFiles,
    deliveryClassificationHint: importantFiles.length > 0 ? 'plugin-update-or-release-check' : 'repository-only',
    diffStat,
    diffBytes,
    diffTruncated,
    diffExcerpt,
    criticContract: {
      isolatedReadOnlyContext: true,
      excludeWorkerRationale: true,
      maxCriticRepairRounds: 2,
      verdictValues: ['PASS', 'BLOCK'],
      rubric: [
        'Every acceptance criterion from the user request/issue is satisfied without unrequested scope expansion.',
        'Plugin-only boundary preserved: no Core edits, node_modules patches, private registry hooks, or credential leaks.',
        'Delivery classification matches changed files (repository-only changes do not touch package.json or shipped runtime).',
        'Focused tests and contract checks cover introduced or fixed behavior and actually ran cleanly.',
        'No silent fallbacks, fabricated evidence, or weakened assertions/timeouts.',
      ],
    },
  }
}

/**
 * Append one validated, secret-checked friction event to an external JSONL ledger.
 */
export async function recordFriction({
  ledgerPath,
  category,
  task = 'tooling',
  summary,
  rootCause = 'unknown',
  resolution = null,
  evidence = null,
  timestamp = new Date().toISOString(),
  root = repositoryRoot,
}) {
  const resolvedLedger = assertExternalLedgerPath(ledgerPath, root)
  if (!FRICTION_CATEGORIES.includes(category)) {
    throw new Error(`Reflection: invalid category. Choose one of: ${FRICTION_CATEGORIES.join(', ')}`)
  }
  if (!ROOT_CAUSES.includes(rootCause)) {
    throw new Error(`Reflection: invalid rootCause. Choose one of: ${ROOT_CAUSES.join(', ')}`)
  }
  if (typeof task !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(task)) {
    throw new Error('Reflection: task must be a short lowercase identifier.')
  }
  if (Number.isNaN(Date.parse(timestamp))) {
    throw new Error('Reflection: timestamp must be a valid ISO-8601 date string.')
  }
  const cleanSummary = assertSafeText(summary, 'summary', MAX_SUMMARY_CHARS, { required: true })
  const cleanResolution = assertSafeText(resolution, 'resolution', MAX_RESOLUTION_CHARS, { required: false })
  const cleanEvidence = assertSafeText(evidence, 'evidence', MAX_EVIDENCE_CHARS, { required: false })

  let existingCount = 0
  try {
    const existing = await readFile(resolvedLedger, 'utf8')
    existingCount = existing.split(/\r?\n/).filter(Boolean).length
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (existingCount >= MAX_LEDGER_RECORDS) {
    throw new Error(`Reflection: ledger reached its ${MAX_LEDGER_RECORDS}-record cap; summarize and archive before recording more.`)
  }

  const entry = {
    schemaVersion: 1,
    timestamp,
    category,
    task,
    rootCause,
    summary: cleanSummary,
    resolution: cleanResolution,
    evidence: cleanEvidence,
  }
  await mkdir(dirname(resolvedLedger), { recursive: true })
  await appendFile(resolvedLedger, `${JSON.stringify(entry)}\n`, 'utf8')
  return {
    schemaVersion: 1,
    kind: 'friction-record-result',
    ok: true,
    ledgerPath: resolvedLedger,
    recordCount: existingCount + 1,
    entry,
  }
}

export function recommendPromotion({ category, rootCause, count }) {
  if (rootCause === 'transient-infra') {
    return {
      target: 'discard',
      priority: 'low',
      rationale: 'Transient infrastructure noise should not bloat rules, skills, or tests.',
    }
  }
  if (
    category === 'contract-drift'
    || rootCause === 'contract-gap'
    || rootCause === 'harness-gap'
    || ((category === 'ci-failure' || category === 'local-failure' || category === 'critic-block') && count >= 2)
  ) {
    return {
      target: 'deterministic-check',
      priority: 'high',
      rationale: 'Sink recurring or structural failures into a deterministic script, contract guard, or unit test.',
    }
  }
  if (rootCause === 'skill-gap' || (category === 'repeated-retry' && count >= 2)) {
    return {
      target: 'on-demand-skill',
      priority: 'medium',
      rationale: 'Distill recurring multi-step workflow friction into an on-demand .github/skills/<name>/SKILL.md entry.',
    }
  }
  if (category === 'user-correction') {
    return count >= 2
      ? {
          target: 'user-memory',
          priority: 'medium',
          rationale: 'Recurring user correction indicates a durable cross-session workflow preference or skill gap.',
        }
      : {
          target: 'on-demand-skill',
          priority: 'low',
          rationale: 'Review whether a single correction belongs in a repo skill, user memory, or was task-specific.',
        }
  }
  return {
    target: 'discard',
    priority: 'low',
    rationale: 'Single one-off failure; monitor before adding permanent harness overhead.',
  }
}

export async function inspectSkillsAndGuideHealth(root = repositoryRoot, agentGuideMaxBytes = AGENT_GUIDE_MAX_BYTES) {
  const guidePath = resolve(root, 'AGENTS.md')
  const guideStat = await stat(guidePath)
  const guideBytes = guideStat.size
  const skillsRoot = resolve(root, '.github', 'skills')
  const skills = []
  try {
    const entries = await readdir(skillsRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const skillFile = resolve(skillsRoot, entry.name, 'SKILL.md')
      try {
        const fileStat = await stat(skillFile)
        const text = await readFile(skillFile, 'utf8')
        const hasFrontmatter = hasValidSkillFrontmatter(text)
        skills.push({
          name: entry.name,
          path: `.github/skills/${entry.name}/SKILL.md`,
          bytes: fileStat.size,
          validFrontmatter: hasFrontmatter,
        })
      } catch {
        skills.push({
          name: entry.name,
          path: `.github/skills/${entry.name}/SKILL.md`,
          bytes: 0,
          validFrontmatter: false,
        })
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  skills.sort((a, b) => a.name.localeCompare(b.name))
  return {
    agentGuideBytes: guideBytes,
    agentGuideMaxBytes,
    agentGuideWithinBudget: guideBytes <= agentGuideMaxBytes,
    skills,
  }
}

/**
 * Summarize an external friction ledger and emit promotion-funnel recommendations + bloat diagnostics.
 */
export async function summarizeFriction({
  ledgerPath,
  windowDays = 7,
  now = new Date(),
  root = repositoryRoot,
  agentGuideMaxBytes = AGENT_GUIDE_MAX_BYTES,
}) {
  const resolvedLedger = assertExternalLedgerPath(ledgerPath, root)
  if (!Number.isInteger(windowDays) || windowDays < 0 || windowDays > 365) {
    throw new Error('Reflection: windowDays must be an integer between 0 and 365.')
  }
  let rawLines = []
  try {
    const content = await readFile(resolvedLedger, 'utf8')
    rawLines = content.split(/\r?\n/).filter(Boolean)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const cutoffMs = windowDays === 0 ? 0 : now.getTime() - windowDays * 86_400_000
  const parsed = []
  let malformedLines = 0
  for (const line of rawLines) {
    try {
      const item = JSON.parse(line)
      if (!item || typeof item !== 'object' || typeof item.timestamp !== 'string' || !FRICTION_CATEGORIES.includes(item.category)) {
        malformedLines += 1
        continue
      }
      const ts = Date.parse(item.timestamp)
      if (Number.isNaN(ts)) {
        malformedLines += 1
        continue
      }
      if (ts >= cutoffMs) parsed.push(item)
    } catch {
      malformedLines += 1
    }
  }

  const clustersMap = new Map()
  for (const item of parsed) {
    const rootCause = ROOT_CAUSES.includes(item.rootCause) ? item.rootCause : 'unknown'
    const task = typeof item.task === 'string' && item.task.length > 0 ? item.task : 'tooling'
    const key = `${item.category}|${task}|${rootCause}`
    const existing = clustersMap.get(key)
    if (existing) {
      existing.count += 1
      if (existing.samples.length < 3) existing.samples.push(item.summary)
      if (item.timestamp > existing.latestAt) existing.latestAt = item.timestamp
    } else {
      clustersMap.set(key, {
        category: item.category,
        task,
        rootCause,
        count: 1,
        latestAt: item.timestamp,
        samples: [item.summary],
      })
    }
  }

  const clusters = [...clustersMap.values()]
    .sort((a, b) => b.count - a.count || b.latestAt.localeCompare(a.latestAt))
    .map(cluster => ({
      ...cluster,
      recommendation: recommendPromotion(cluster),
    }))

  const health = await inspectSkillsAndGuideHealth(root, agentGuideMaxBytes)
  const pruningSuggestions = []
  if (!health.agentGuideWithinBudget) {
    pruningSuggestions.push(
      `AGENTS.md is ${health.agentGuideBytes} bytes (over ${health.agentGuideMaxBytes}-byte ceiling); move specialized workflows into .github/skills/ or deterministic checks.`,
    )
  }
  for (const skill of health.skills) {
    if (!skill.validFrontmatter) {
      pruningSuggestions.push(`Fix missing/invalid YAML frontmatter in ${skill.path}.`)
    }
  }

  return {
    schemaVersion: 1,
    kind: 'reflection-summary',
    ok: true,
    ledgerPath: resolvedLedger,
    windowDays,
    totalRecordsInLedger: rawLines.length,
    matchedRecords: parsed.length,
    malformedLines,
    clusters,
    health,
    pruningSuggestions,
    promotionOrder: ['deterministic-check', 'on-demand-skill', 'user-memory', 'discard'],
    deliveryRule: 'Propose any resulting script, test, or skill updates via a small repository-only PR; never silently mutate main.',
  }
}

const ALLOWED_FLAGS = Object.freeze({
  'critic-packet': new Set(['base', 'max-diff-bytes']),
  record: new Set(['ledger', 'category', 'task', 'summary', 'root-cause', 'resolution', 'evidence']),
  summarize: new Set(['ledger', 'window-days']),
})

function parseStrictNonNegativeInt(raw, flagName) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new Error(`Reflection: --${flagName} must be a non-negative integer.`)
  }
  return Number(raw)
}

function parseFlags(args, allowed) {
  const flags = {}
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (!token.startsWith('--')) throw new Error(`Reflection: unexpected positional argument ${JSON.stringify(token)}.`)
    const key = token.slice(2)
    if (!allowed.has(key)) {
      throw new Error(`Reflection: unknown flag --${key}. Allowed: ${[...allowed].map(k => `--${k}`).join(', ')}`)
    }
    if (Object.hasOwn(flags, key)) {
      throw new Error(`Reflection: duplicate flag --${key}.`)
    }
    const value = args[i + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Reflection: flag --${key} requires a value.`)
    }
    flags[key] = value
    i += 1
  }
  return flags
}

export async function reflectMain(args, root = repositoryRoot) {
  const json = args.includes('--json')
  const rest = args.filter(arg => arg !== '--json')
  const [subcommand, ...flagArgs] = rest
  try {
    if (!Object.hasOwn(ALLOWED_FLAGS, subcommand)) {
      throw new Error('Usage: node scripts/agent.mjs reflect critic-packet [--base REF] [--max-diff-bytes N] [--json] | record --ledger FILE --category CAT --summary TEXT [--task TASK] [--root-cause CAUSE] [--resolution TEXT] [--evidence REF] [--json] | summarize --ledger FILE [--window-days N] [--json]')
    }
    const flags = parseFlags(flagArgs, ALLOWED_FLAGS[subcommand])
    let result
    if (subcommand === 'critic-packet') {
      result = await buildCriticPacket({
        root,
        baseRef: flags.base ?? 'origin/main',
        maxDiffBytes: flags['max-diff-bytes'] !== undefined
          ? parseStrictNonNegativeInt(flags['max-diff-bytes'], 'max-diff-bytes')
          : DEFAULT_MAX_DIFF_BYTES,
      })
    } else if (subcommand === 'record') {
      result = await recordFriction({
        root,
        ledgerPath: flags.ledger,
        category: flags.category,
        task: flags.task ?? 'tooling',
        summary: flags.summary,
        rootCause: flags['root-cause'] ?? 'unknown',
        resolution: flags.resolution ?? null,
        evidence: flags.evidence ?? null,
      })
    } else {
      result = await summarizeFriction({
        root,
        ledgerPath: flags.ledger,
        windowDays: flags['window-days'] !== undefined
          ? parseStrictNonNegativeInt(flags['window-days'], 'window-days')
          : 7,
      })
    }
    console.log(JSON.stringify(result, null, 2))
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (json) console.log(JSON.stringify({ schemaVersion: 1, ok: false, error: message }))
    else console.error(message)
    return 2
  }
}
