import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const repository = 'https://api.github.com/repos/deepseek-ai/deepseek-harness'
const desktop = 'https://download.deepseek.com/dsh-desk'
const npm = 'https://registry.npmjs.org'
const packageName = '@deepseek-ai/dsh-llm-pi-ai'
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.(0|[1-9]\d*))?$/u
const sha512Pattern = /^[A-Za-z0-9+/]{85}[AQgw]==$/u
const sha1Pattern = /^[a-f0-9]{40}$/u
const maxInstaller = 1024 ** 3
const channels = ['stable', 'nightly']
const installerUrl = (version, channel) => `${desktop}/bin/win-x64/${channel}/deepseek-harness-${version}-win-x64.exe`

export function compareVersions(a, b) {
  const parts = version => {
    const m = versionPattern.exec(version)
    if (!m) throw new Error('Unsupported upstream version')
    return [BigInt(m[1]), BigInt(m[2]), BigInt(m[3]),
      ['alpha', 'beta', 'rc', undefined].indexOf(m[4]), BigInt(m[5] ?? 0)]
  }
  const right = parts(b)
  for (const [index, value] of parts(a).entries()) {
    if (value !== right[index]) return value < right[index] ? -1 : 1
  }
  return 0
}

// This is a strict projection of the official single Windows x64 installer
// feed, not a general YAML loader. Unknown feed layouts fail closed.
export function parseDesktopFeed(text) {
  const scalar = (key, indent) => {
    const matches = [...text.matchAll(new RegExp(`^ {${indent}}${key}: ([^\\r\\n]+)$`, 'gmu'))]
    if (matches.length !== 1) throw new Error(`Invalid Desktop feed field: ${key}`)
    const [line, value] = matches[0]
    return value === '>-'
      ? text.slice(matches[0].index + line.length).match(/^\r?\n +([^\r\n]+)(?:\r?\n|$)/u)?.[1]
      : value
  }
  const version = scalar('version', 0)
  const path = scalar('path', 0)
  const sha512 = scalar('sha512', 0)
  const bytes = Number(scalar('size', 4))
  if (!versionPattern.test(version) || !sha512Pattern.test(sha512 ?? '')
    || !channels.some(channel => path === installerUrl(version, channel))
    || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > maxInstaller
    || scalar('sha512', 4) !== sha512
    || scalar('- url', 2) !== path) {
    throw new Error('Invalid Desktop feed installer evidence')
  }
  return { version, url: path, sha512, bytes }
}

export async function selectUpstream({ versions, installers, baseline, target, includePrerelease = true, verify, historical = () => [] }) {
  if (!versionPattern.test(baseline) || (target && !versionPattern.test(target))) throw new Error('Invalid upstream version input')
  if (target && compareVersions(target, baseline) < 0) throw new Error('Refusing an upstream downgrade')
  const eligible = [...new Set(versions)].filter(v => versionPattern.test(v)
    && (includePrerelease || !v.includes('-'))
    && (target ? v === target : compareVersions(v, baseline) >= 0))
  const skipped = []
  for (const version of eligible.sort((a, b) => compareVersions(b, a))) {
    const feed = installers.filter(installer => installer.version === version)
    const variants = [...feed, ...historical(version).filter(item => !feed.some(value => value.url === item.url))]
    if (!variants.length) skipped.push({ version, reason: 'no-official-desktop-evidence' })
    for (const installer of variants) {
      const verified = await verify(version, installer)
      if (verified) return { kind: version === baseline ? 'current' : 'candidate', version, ...verified, skipped }
      skipped.push({ version, reason: 'official-artifact-not-found' })
    }
  }
  throw new Error(target ? `Target ${target} is not jointly verifiable` : 'No newer jointly verifiable upstream version or verifiable current baseline')
}

async function request(url, { token, missing = false, timeout = 30000 } = {}) {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
    headers: token ? { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } : {},
  })
  if (missing && response.status === 404) return null
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}`)
  return response
}

async function exactTagCommit(version, token) {
  const ref = await request(`${repository}/git/ref/tags/dsh-v${version}`, { token, missing: true })
  if (!ref) return null
  let { object } = await ref.json()
  for (let depth = 0; depth < 4; depth++) {
    if (!sha1Pattern.test(object?.sha ?? '')) break
    if (object.type === 'commit') return object.sha
    if (object.type !== 'tag') break
    ;({ object } = await (await request(`${repository}/git/tags/${object.sha}`, { token })).json())
  }
  throw new Error('Invalid exact upstream tag object')
}

async function officialVersions(token) {
  const versions = []
  for (let page = 1; page <= 5; page++) {
    const response = await request(`${repository}/tags?per_page=100&page=${page}`, { token })
    const tags = await response.json()
    if (!Array.isArray(tags)) throw new Error('Invalid official tag listing')
    for (const { name } of tags) {
      if (typeof name === 'string' && name.startsWith('dsh-v') && versionPattern.test(name.slice(5))) versions.push(name.slice(5))
    }
    if (!response.headers.get('link')?.includes('rel="next"')) return versions
  }
  throw new Error('Official tag listing exceeded the pagination bound')
}

export function verifyInstallerSignature(path) {
  const result = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
    $s = Get-AuthenticodeSignature -LiteralPath $env:DSH_ADAPT_INSTALLER
    if ($s.Status -ne 'Valid' -or
      $s.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -cne 'Hangzhou DeepSeek Artificial Intelligence Co., Ltd.') {
      exit 1
    }
  `], { env: { ...process.env, DSH_ADAPT_INSTALLER: resolve(path) }, timeout: 45000 })
  if (result.length) throw new Error('Unexpected Authenticode verification output')
}

async function verifiedDownload(url, expected, { bytes, max, output } = {}) {
  const response = await request(url, { missing: true, timeout: 180000 })
  if (!response) return null
  const sha512 = createHash('sha512')
  const sha256 = createHash('sha256')
  let received = 0
  const bound = new Transform({
    transform(chunk, _encoding, done) {
      received += chunk.length
      if (received > (bytes ?? max)) return done(new Error('Upstream artifact exceeds its byte bound'))
      sha512.update(chunk)
      sha256.update(chunk)
      done(null, chunk)
    },
  })
  const destination = output ? createWriteStream(output, { flags: 'wx' })
    : new Writable({ write(_chunk, _encoding, done) { done() } })
  let owned = false
  if (output) destination.once('open', () => { owned = true })
  try {
    await pipeline(response.body, bound, destination)
    if (received === 0 || (bytes && received !== bytes) || (expected && sha512.digest('base64') !== expected)) {
      throw new Error('Upstream artifact size or SHA-512 mismatch')
    }
    return { bytes: received, sha256: sha256.digest('hex') }
  } catch (error) {
    if (owned) await rm(output)
    throw error
  }
}

async function resolveUpstream({ target, output, installerPath, includePrerelease }) {
  const baseline = JSON.parse(await readFile('package.json', 'utf8')).engines.dsh
  const installers = []
  for (const channel of channels) {
    const response = await request(`${desktop}/feeds/win-x64/${channel}.yml`, { missing: true })
    if (!response) continue
    const text = await response.text()
    if (text.length > 64 * 1024) throw new Error('Desktop feed exceeds metadata bound')
    const installer = parseDesktopFeed(text)
    if (!installers.some(entry => entry.url === installer.url && entry.sha512 === installer.sha512)) installers.push(installer)
  }
  const token = process.env.GH_TOKEN
  const versions = target ? [target] : await officialVersions(token)
  const plan = await selectUpstream({
    versions, installers, baseline, target, includePrerelease,
    historical: version => channels.map(channel => ({ version, url: installerUrl(version, channel) })),
    verify: async (version, installer) => {
      const tag = `dsh-v${version}`
      const commit = await exactTagCommit(version, token)
      if (!commit) return null
      const response = await request(`${npm}/${encodeURIComponent(packageName)}/${version}`, { missing: true })
      if (!response) return null
      const metadata = await response.json()
      const tarball = `${npm}/${packageName}/-/dsh-llm-pi-ai-${version}.tgz`
      const integrity = metadata.dist?.integrity
      if (metadata.version !== version || metadata.name !== packageName || metadata.dist?.tarball !== tarball
        || typeof integrity !== 'string' || !integrity.startsWith('sha512-') || !sha512Pattern.test(integrity.slice(7))) {
        throw new Error('Invalid official npm artifact evidence')
      }
      if (!(await verifiedDownload(tarball, integrity.slice(7), { max: 64 * 1024 ** 2 }))) return null
      const historical = !installer.sha512
      if (historical) {
        const available = await fetch(installer.url, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(30000) })
        if (available.status === 404) return null
        if (!available.ok) throw new Error(`HTTP ${available.status} from official Desktop installer`)
        if (!installerPath || process.platform !== 'win32') throw new Error('Historical installer verification needs a Windows scratch path')
      }
      const downloaded = await verifiedDownload(installer.url, installer.sha512, {
        bytes: installer.bytes, max: maxInstaller, output: historical || version !== baseline ? installerPath : undefined,
      })
      if (!downloaded) return null
      if (historical) {
        try {
          verifyInstallerSignature(installerPath)
        } catch (error) {
          await rm(installerPath)
          throw error
        }
      }
      return { tag, commit, npmIntegrity: integrity, installer: {
        ...installer, ...downloaded, proof: historical ? 'official-authenticode' : 'feed-sha512',
      } }
    },
  })
  await writeFile(output, `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx' })
  console.log(JSON.stringify(plan))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: {
    target: { type: 'string' }, output: { type: 'string' }, installer: { type: 'string' },
    'stable-only': { type: 'boolean' },
  } })
  if (!values.output) throw new Error('An output path is required')
  await resolveUpstream({
    target: values.target, output: values.output, installerPath: values.installer,
    includePrerelease: !values['stable-only'],
  })
}
import { execFileSync } from 'node:child_process'
