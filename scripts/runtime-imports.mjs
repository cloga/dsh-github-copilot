import { isBuiltin } from 'node:module'

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'yield', 'await', 'of', 'else', 'do', 'export', 'default',
])
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with'])
const STATEMENT_STOP_KEYWORDS = new Set(['import', 'export', 'function', 'class', 'const', 'let', 'var'])

function isIdentStart(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36
}

function isIdentPart(code) {
  return isIdentStart(code) || (code >= 48 && code <= 57)
}

function readStringLiteral(source, start) {
  const quote = source[start]
  let value = ''
  let index = start + 1
  while (index < source.length) {
    const ch = source[index]
    if (ch === '\\') {
      const next = source[index + 1]
      if (next === undefined) return { value, end: source.length }
      if (next === 'n') value += '\n'
      else if (next === 'r') value += '\r'
      else if (next === 't') value += '\t'
      else value += next
      index += 2
      continue
    }
    if (ch === quote) return { value, end: index + 1 }
    value += ch
    index++
  }
  return { value, end: source.length }
}

function tokenizeJs(source) {
  const tokens = []
  const templateDepths = []
  const parenIsControl = []
  let index = 0
  let prev = null
  const canStartRegex = () => {
    if (prev === null) return true
    if (prev.type === 'ident') return REGEX_PREV_KEYWORDS.has(prev.value)
    if (prev.type === 'punct') {
      if (prev.value === ')') return prev.allowRegex === true
      return prev.value !== ']' && prev.value !== '++' && prev.value !== '--'
    }
    return false
  }
  while (index < source.length) {
    const code = source.charCodeAt(index)
    if (code <= 32) { index++; continue }
    const ch = source[index]
    const next = source[index + 1]
    if (ch === '/' && next === '/') {
      index += 2
      while (index < source.length && source[index] !== '\n') index++
      continue
    }
    if (ch === '/' && next === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index++
      index += 2
      continue
    }
    if (ch === '\'' || ch === '"') {
      const parsed = readStringLiteral(source, index)
      prev = { type: 'string', value: parsed.value }
      tokens.push(prev)
      index = parsed.end
      continue
    }
    if (ch === '`') {
      index++
      let openedExpr = false
      while (index < source.length) {
        if (source[index] === '\\') { index += 2; continue }
        if (source[index] === '`') { index++; break }
        if (source[index] === '$' && source[index + 1] === '{') {
          templateDepths.push(0)
          index += 2
          openedExpr = true
          prev = { type: 'punct', value: '${' }
          tokens.push(prev)
          break
        }
        index++
      }
      if (!openedExpr) {
        prev = { type: 'template', value: '' }
        tokens.push(prev)
      }
      continue
    }
    if (ch === '}' && templateDepths.length > 0 && templateDepths[templateDepths.length - 1] === 0) {
      templateDepths.pop()
      index++
      let openedExpr = false
      while (index < source.length) {
        if (source[index] === '\\') { index += 2; continue }
        if (source[index] === '`') { index++; break }
        if (source[index] === '$' && source[index + 1] === '{') {
          templateDepths.push(0)
          index += 2
          openedExpr = true
          prev = { type: 'punct', value: '${' }
          tokens.push(prev)
          break
        }
        index++
      }
      if (!openedExpr) {
        prev = { type: 'template', value: '' }
        tokens.push(prev)
      }
      continue
    }
    if (ch === '/' && canStartRegex()) {
      index++
      let inClass = false
      while (index < source.length) {
        const c = source[index]
        if (c === '\\') { index += 2; continue }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) { index++; break }
        else if (c === '\n') break
        index++
      }
      while (index < source.length && isIdentStart(source.charCodeAt(index))) index++
      prev = { type: 'regex', value: '' }
      tokens.push(prev)
      continue
    }
    if (isIdentStart(code)) {
      const start = index
      index++
      while (index < source.length && isIdentPart(source.charCodeAt(index))) index++
      prev = { type: 'ident', value: source.slice(start, index) }
      tokens.push(prev)
      continue
    }
    if (code >= 48 && code <= 57) {
      const start = index
      index++
      while (index < source.length && (isIdentPart(source.charCodeAt(index)) || source[index] === '.')) index++
      prev = { type: 'number', value: source.slice(start, index) }
      tokens.push(prev)
      continue
    }
    if (ch === '{' && templateDepths.length > 0) templateDepths[templateDepths.length - 1]++
    else if (ch === '}' && templateDepths.length > 0) templateDepths[templateDepths.length - 1]--
    const pair = source.slice(index, index + 2)
    if (pair === '++' || pair === '--' || pair === '=>') {
      prev = { type: 'punct', value: pair }
      tokens.push(prev)
      index += 2
      continue
    }
    if (ch === '(') {
      parenIsControl.push(prev?.type === 'ident' && CONTROL_PAREN_KEYWORDS.has(prev.value))
      prev = { type: 'punct', value: '(' }
      tokens.push(prev)
      index++
      continue
    }
    if (ch === ')') {
      const allowRegex = parenIsControl.length > 0 ? parenIsControl.pop() : false
      prev = { type: 'punct', value: ')', allowRegex }
      tokens.push(prev)
      index++
      continue
    }
    prev = { type: 'punct', value: ch }
    tokens.push(prev)
    index++
  }
  return tokens
}

/** Extract static/dynamic ESM imports, re-exports, import.meta.resolve, and require() string specifiers. */
export function extractRuntimeImportSpecifiers(source) {
  const tokens = tokenizeJs(source)
  const specifiers = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    const prev = i > 0 ? tokens[i - 1] : null
    if (token.type !== 'ident') continue
    if (token.value === 'import' && prev?.value !== '.') {
      const next = tokens[i + 1]
      if (next?.type === 'string') {
        specifiers.push(next.value)
        continue
      }
      if (next?.type === 'punct' && next.value === '(') {
        const arg = tokens[i + 2]
        const close = tokens[i + 3]
        if (arg?.type === 'string' && (close?.value === ')' || close?.value === ',')) {
          specifiers.push(arg.value)
        }
        continue
      }
      if (next?.value === '.') {
        if (tokens[i + 2]?.value === 'meta'
          && tokens[i + 3]?.value === '.' && tokens[i + 4]?.value === 'resolve'
          && tokens[i + 5]?.value === '(' && tokens[i + 6]?.type === 'string'
          && (tokens[i + 7]?.value === ')' || tokens[i + 7]?.value === ',')) {
          specifiers.push(tokens[i + 6].value)
        }
        continue
      }
      if (next?.type === 'ident' || next?.value === '*' || next?.value === '{') {
        let depth = 0
        for (let j = i + 1; j < tokens.length; j++) {
          const candidate = tokens[j]
          if (candidate.value === '{') depth++
          else if (candidate.value === '}') depth = Math.max(0, depth - 1)
          else if (depth === 0 && (candidate.value === ';'
            || (candidate.type === 'ident' && STATEMENT_STOP_KEYWORDS.has(candidate.value)))) break
          else if (depth === 0 && candidate.type === 'ident' && candidate.value === 'from'
            && tokens[j + 1]?.type === 'string') {
            specifiers.push(tokens[j + 1].value)
            i = j + 1
            break
          }
        }
      }
      continue
    }
    if (token.value === 'export' && prev?.value !== '.') {
      const next = tokens[i + 1]
      if (next?.value === '{') {
        let depth = 0
        for (let j = i + 1; j < tokens.length; j++) {
          const candidate = tokens[j]
          if (candidate.value === '{') depth++
          else if (candidate.value === '}') {
            depth = Math.max(0, depth - 1)
            if (depth === 0) {
              if (tokens[j + 1]?.type === 'ident' && tokens[j + 1]?.value === 'from'
                && tokens[j + 2]?.type === 'string') {
                specifiers.push(tokens[j + 2].value)
                i = j + 2
              }
              break
            }
          }
        }
      } else if (next?.value === '*') {
        if (tokens[i + 2]?.type === 'ident' && tokens[i + 2]?.value === 'from'
          && tokens[i + 3]?.type === 'string') {
          specifiers.push(tokens[i + 3].value)
          i += 3
        } else if (tokens[i + 2]?.type === 'ident' && tokens[i + 2]?.value === 'as'
          && tokens[i + 3]?.type === 'ident'
          && tokens[i + 4]?.type === 'ident' && tokens[i + 4]?.value === 'from'
          && tokens[i + 5]?.type === 'string') {
          specifiers.push(tokens[i + 5].value)
          i += 5
        }
      }
      continue
    }
    if ((token.value === 'require' || token.value === '__require')
      && prev?.value !== '.' && prev?.value !== 'function' && prev?.value !== 'class') {
      if (tokens[i + 1]?.value === '(' && tokens[i + 2]?.type === 'string' && tokens[i + 3]?.value === ')') {
        specifiers.push(tokens[i + 2].value)
      }
    }
  }
  return specifiers
}

export function packageNameFromSpecifier(specifier) {
  if (typeof specifier !== 'string' || specifier.length === 0) return undefined
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..'
    || specifier.startsWith('/') || specifier.startsWith('#') || specifier.startsWith('file:')) {
    return undefined
  }
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier
  }
  return specifier.split('/')[0]
}

export function importsRuntimePackage(source, packageName) {
  return extractRuntimeImportSpecifiers(source).some(specifier =>
    specifier === packageName || specifier.startsWith(`${packageName}/`))
}

/**
 * Verify built `lib/*.js` bundles import only Node built-ins, relative paths,
 * package subpath imports (`#...`), declared `peerDependencies` (or declared
 * `dependencies`), and for `lib/client.js`, declared `dsh.client.external`.
 */
export function auditBuiltBundleImports(files, manifest) {
  const peerNames = new Set(Object.keys(manifest?.peerDependencies ?? {}))
  const depNames = new Set(Object.keys(manifest?.dependencies ?? {}))
  const clientExternals = new Set(Array.isArray(manifest?.dsh?.client?.external) ? manifest.dsh.client.external : [])
  const violations = []
  let checkedFiles = 0
  for (const [relativePath, source] of files) {
    const normalized = relativePath.replaceAll('\\', '/')
    if (!normalized.startsWith('lib/') || !normalized.endsWith('.js')) continue
    checkedFiles++
    const isClient = normalized === 'lib/client.js'
    const specifiers = extractRuntimeImportSpecifiers(source)
    for (const specifier of specifiers) {
      const pkgName = packageNameFromSpecifier(specifier)
      if (pkgName === undefined) continue
      if (isClient) {
        if (!clientExternals.has(pkgName)) {
          violations.push({ file: normalized, specifier, packageName: pkgName })
        }
        continue
      }
      if (isBuiltin(specifier)) continue
      if (peerNames.has(pkgName) || depNames.has(pkgName)) continue
      violations.push({ file: normalized, specifier, packageName: pkgName })
    }
  }
  return { checkedFiles, violations }
}
