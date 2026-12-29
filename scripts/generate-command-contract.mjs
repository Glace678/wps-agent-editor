import { existsSync } from 'node:fs'
import { readFile, writeFile, rename } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from './lib/comment-utils.mjs'

const INJECTED_TAURI_TYPES = new Set([
  'State',
  'Window',
  'WebviewWindow',
  'AppHandle',
  'Channel',
])

export function snakeToCamel(name) {
  return name.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase())
}

function formatCommandKey(rawName, renameAll, fnName) {
  switch (renameAll) {
    case 'camelCase':
      return snakeToCamel(rawName)
    case 'snake_case':
      return rawName
    case 'PascalCase': {
      const camel = snakeToCamel(rawName)
      return camel ? `${camel[0].toUpperCase()}${camel.slice(1)}` : camel
    }
    case 'kebab-case':
      return rawName.replaceAll('_', '-')
    case 'SCREAMING_SNAKE_CASE':
      return rawName.toUpperCase()
    default:
      throw new Error(`Unsupported #[tauri::command(rename_all = "${renameAll}")] on ${fnName}`)
  }
}

function skipString(source, index) {
  const quote = source[index]
  let i = index + 1
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2
      continue
    }
    if (source[i] === quote) return i
    i += 1
  }
  return source.length - 1
}

function findMatching(source, openIndex, openChar, closeChar) {
  let depth = 0
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '\'' || ch === '"' || ch === '`') {
      // In Rust, `'_` or `'a` is a lifetime, not a char literal, unless closed by `'`.
      if (ch === '\'' && source[i + 1] !== '\\' && source[i + 2] !== '\'') {
        continue
      }
      i = skipString(source, i)
      continue
    }
    if (ch === openChar) depth += 1
    else if (ch === closeChar) {
      // TypeScript arrow-function generics (`() => void`) and Rust return arrows
      // (`fn() -> ()`) contain `>` that does not close an angle-bracket list.
      if (openChar === '<' && closeChar === '>' && i > openIndex && (source[i - 1] === '=' || source[i - 1] === '-')) {
        continue
      }
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function splitTopLevel(text, delimiter, trackAngles) {
  const parts = []
  let start = 0
  let paren = 0
  let brace = 0
  let bracket = 0
  let angle = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\'' || ch === '"' || ch === '`') {
      if (trackAngles && ch === '\'' && text[i + 1] !== '\\' && text[i + 2] !== '\'') {
        continue
      }
      i = skipString(text, i)
      continue
    }
    if (ch === '(') paren += 1
    else if (ch === ')') paren -= 1
    else if (ch === '{') brace += 1
    else if (ch === '}') brace -= 1
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket -= 1
    else if (trackAngles && ch === '<') angle += 1
    else if (trackAngles && ch === '>' && text[i - 1] !== '=' && text[i - 1] !== '-') angle -= 1
    else if (ch === delimiter && paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

function findTopLevelTernary(expr) {
  let paren = 0
  let brace = 0
  let bracket = 0
  let questionIdx = -1
  let nestedTernary = 0
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipString(expr, i)
      continue
    }
    if (ch === '(') paren += 1
    else if (ch === ')') paren -= 1
    else if (ch === '{') brace += 1
    else if (ch === '}') brace -= 1
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket -= 1
    else if (paren === 0 && brace === 0 && bracket === 0) {
      if (ch === '?') {
        // Ignore optional chaining `?.` and nullish coalescing `??`
        if (expr[i + 1] === '.' || expr[i + 1] === '?' || expr[i - 1] === '?') continue
        if (questionIdx === -1) questionIdx = i
        else nestedTernary += 1
      } else if (ch === ':' && questionIdx !== -1) {
        if (nestedTernary === 0) {
          return {
            consequent: expr.slice(questionIdx + 1, i).trim(),
            alternate: expr.slice(i + 1).trim(),
          }
        }
        nestedTernary -= 1
      }
    }
  }
  return null
}

function extractRustBaseType(rawType) {
  let cleaned = rawType.trim()
  while (cleaned.startsWith('&')) {
    cleaned = cleaned.slice(1).trim()
    if (cleaned.startsWith('\'')) {
      cleaned = cleaned.replace(/^'[a-zA-Z0-9_]+\s+/, '')
    }
    if (cleaned.startsWith('mut ')) {
      cleaned = cleaned.slice(4).trim()
    }
  }
  const beforeGeneric = cleaned.split('<')[0].trim()
  const segments = beforeGeneric.split('::')
  return segments[segments.length - 1].trim()
}

export function extractRustCommandParams(rustSource, fnName) {
  const clean = stripComments(rustSource)
  const pattern = new RegExp(
    `#\\[tauri::command(?:\\(([^)]*)\\))?\\](?:\\s*#\\[[^\\]]*\\])*\\s*pub\\s+(?:async\\s+)?fn\\s+${fnName}\\s*\\(`,
  )
  const match = pattern.exec(clean)
  if (!match) return null
  const attrArgs = match[1] ?? ''
  const renameAllMatch = /\brename_all\s*=\s*"([^"]+)"/.exec(attrArgs)
  const renameAll = renameAllMatch ? renameAllMatch[1] : 'camelCase'
  const openParen = match.index + match[0].length - 1
  const closeParen = findMatching(clean, openParen, '(', ')')
  if (closeParen < 0) return null
  const paramBody = clean.slice(openParen + 1, closeParen).trim()
  const expectedKeys = []
  const requiredKeys = []
  const channelKeys = []
  let isRawRequest = false

  if (paramBody) {
    for (const part of splitTopLevel(paramBody, ',', true)) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const colon = trimmed.indexOf(':')
      if (colon < 0) continue
      const rawName = trimmed.slice(0, colon).trim().replace(/^mut\s+/, '')
      const rawType = trimmed.slice(colon + 1).trim()
      const baseType = extractRustBaseType(rawType)
      const wireKey = formatCommandKey(rawName, renameAll, fnName)
      if (baseType === 'Channel') {
        channelKeys.push(wireKey)
        continue
      }
      if (INJECTED_TAURI_TYPES.has(baseType)) continue
      if (baseType === 'Request') {
        isRawRequest = true
        continue
      }
      expectedKeys.push(wireKey)
      if (baseType !== 'Option') {
        requiredKeys.push(wireKey)
      }
    }
  }

  return {
    name: fnName,
    expectedKeys,
    requiredKeys,
    channelKeys,
    isRawRequest,
  }
}

function parseCommandSymbolMap(mappingSource) {
  const clean = stripComments(mappingSource)
  const exportMatch = /export\s+const\s+DESKTOP_COMMANDS\s*=\s*\{/.exec(clean)
  if (!exportMatch) return new Map()
  const openBrace = exportMatch.index + exportMatch[0].length - 1
  const closeBrace = findMatching(clean, openBrace, '{', '}')
  if (closeBrace < 0) return new Map()
  const body = clean.slice(openBrace + 1, closeBrace)
  const map = new Map()

  for (const groupEntry of splitTopLevel(body, ',', false)) {
    const trimmed = groupEntry.trim()
    if (!trimmed) continue
    const colon = trimmed.indexOf(':')
    if (colon < 0) continue
    const groupKey = trimmed.slice(0, colon).trim().replace(/^['"`]|['"`]$/g, '')
    const value = trimmed.slice(colon + 1).trim()
    if (value.startsWith('{') && value.endsWith('}')) {
      for (const memberEntry of splitTopLevel(value.slice(1, -1), ',', false)) {
        const mTrimmed = memberEntry.trim()
        if (!mTrimmed) continue
        const mColon = mTrimmed.indexOf(':')
        if (mColon < 0) continue
        const memberKey = mTrimmed.slice(0, mColon).trim().replace(/^['"`]|['"`]$/g, '')
        const mVal = mTrimmed.slice(mColon + 1).trim()
        const strMatch = /^(?:'([a-z][a-z0-9_]*)'|"([a-z][a-z0-9_]*)"|`([a-z][a-z0-9_]*)`)$/.exec(mVal)
        if (strMatch) {
          map.set(`DESKTOP_COMMANDS.${groupKey}.${memberKey}`, strMatch[1] ?? strMatch[2] ?? strMatch[3])
        }
      }
    } else {
      const strMatch = /^(?:'([a-z][a-z0-9_]*)'|"([a-z][a-z0-9_]*)"|`([a-z][a-z0-9_]*)`)$/.exec(value)
      if (strMatch) {
        map.set(`DESKTOP_COMMANDS.${groupKey}`, strMatch[1] ?? strMatch[2] ?? strMatch[3])
      }
    }
  }
  return map
}

function extractObjectLiteralKeys(objectExpr) {
  const inner = objectExpr.slice(1, -1).trim()
  if (!inner) return []
  const keys = []
  for (const prop of splitTopLevel(inner, ',', false)) {
    const trimmed = prop.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('...')) {
      const spreadExpr = trimmed.slice(3).trim()
      if (/^accessArgs\s*\(/.test(spreadExpr)) {
        keys.push('path', 'grantId')
      } else {
        keys.push(`...${spreadExpr}`)
      }
      continue
    }
    const colon = trimmed.indexOf(':')
    if (colon >= 0) {
      const key = trimmed.slice(0, colon).trim().replace(/^['"`]|['"`]$/g, '')
      keys.push(key)
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) {
      keys.push(trimmed)
    } else {
      keys.push(trimmed)
    }
  }
  return keys
}

export function extractPayloadBranches(rawExpr) {
  if (rawExpr === undefined) return [{ kind: 'none' }]
  let expr = rawExpr.trim()
  while (expr.startsWith('(') && expr.endsWith(')') && findMatching(expr, 0, '(', ')') === expr.length - 1) {
    expr = expr.slice(1, -1).trim()
  }
  if (!expr || expr === 'undefined') return [{ kind: 'none' }]
  const ternary = findTopLevelTernary(expr)
  if (ternary) {
    return [
      ...extractPayloadBranches(ternary.consequent),
      ...extractPayloadBranches(ternary.alternate),
    ]
  }
  if (/^accessArgs\s*\(/.test(expr)) {
    return [{ kind: 'object', keys: ['path', 'grantId'] }]
  }
  if (/^toCustomProviderSaveArgs\s*\(/.test(expr)) {
    return [{ kind: 'object', keys: ['provider'] }]
  }
  if (expr.startsWith('{') && expr.endsWith('}') && findMatching(expr, 0, '{', '}') === expr.length - 1) {
    return [{ kind: 'object', keys: extractObjectLiteralKeys(expr) }]
  }
  return [{ kind: 'raw', expr }]
}

export function extractFrontendInvokeCalls(desktopSource, symbolMap) {
  const clean = stripComments(desktopSource)
  const calls = []
  const calleePattern = /\b(desktopTransport\.invoke|invokeDesktop|appVoid|readBinaryEnvelope)\b/g
  let match
  while ((match = calleePattern.exec(clean)) !== null) {
    const callee = match[1]
    // Skip function declarations like `async function invokeDesktop<T>(`
    const prefix = clean.slice(Math.max(0, match.index - 20), match.index)
    if (/\bfunction\s+$/.test(prefix)) continue

    let cursor = match.index + callee.length
    while (cursor < clean.length && /\s/.test(clean[cursor])) cursor += 1
    // Skip optional TypeScript generic type arguments `<...>`
    if (clean[cursor] === '<') {
      const closeAngle = findMatching(clean, cursor, '<', '>')
      if (closeAngle < 0) continue
      cursor = closeAngle + 1
      while (cursor < clean.length && /\s/.test(clean[cursor])) cursor += 1
    }
    if (clean[cursor] !== '(') continue
    const closeParen = findMatching(clean, cursor, '(', ')')
    if (closeParen < 0) continue

    const args = splitTopLevel(clean.slice(cursor + 1, closeParen), ',', false).map((arg) => arg.trim())
    const cmdArg = args[0] ?? ''
    let command = symbolMap.get(cmdArg)
    if (!command) {
      const literalMatch = /^(?:'([a-z][a-z0-9_]*)'|"([a-z][a-z0-9_]*)"|`([a-z][a-z0-9_]*)`)$/.exec(cmdArg)
      if (literalMatch) command = literalMatch[1] ?? literalMatch[2] ?? literalMatch[3]
    }
    if (!command) continue

    const branches = callee === 'readBinaryEnvelope'
      ? [{ kind: 'object', keys: ['path', 'grantId'] }]
      : extractPayloadBranches(args[1])

    calls.push({ command, callee, rawPayload: args[1] ?? '', branches })
  }
  return calls
}

async function resolveRustCommandFile(commandsDir, modPath) {
  const segments = modPath.split('::')
  const direct = join(commandsDir, ...segments.slice(0, -1), `${segments[segments.length - 1]}.rs`)
  if (existsSync(direct)) return direct
  const modFile = join(commandsDir, ...segments, 'mod.rs')
  if (existsSync(modFile)) return modFile
  return null
}

export async function validateCommandContracts(repoRoot, options = {}) {
  const rustPath = resolve(repoRoot, 'src-tauri/src/lib.rs')
  const mappingPath = resolve(repoRoot, 'src/platform/commands.ts')
  const outputPath = resolve(repoRoot, 'src/platform/generated-command-names.ts')
  const commandsDir = resolve(repoRoot, 'src-tauri/src/commands')
  const desktopPath = resolve(repoRoot, 'src/platform/desktop.ts')
  const write = options.write ?? false

  // Strip Rust/JS comments before extracting, so a command-looking token inside a
  // comment or string literal is not mistaken for a real registration.
  const rust = await readFile(rustPath, 'utf8')
  const mapping = await readFile(mappingPath, 'utf8')
  const handler = stripComments(rust).match(/tauri::generate_handler!\s*\[([\s\S]*?)\]/)?.[1]
  if (!handler) throw new Error('Could not find tauri::generate_handler! in src-tauri/src/lib.rs')

  // Each comma-separated entry must look like `commands::<path>::<command>`. The
  // module path may contain digits (e.g. commands::v2::foo). Any entry we cannot
  // parse is a hard error rather than being silently dropped.
  const registeredEntries = []
  const unrecognized = []
  for (const entry of handler.split(',')) {
    const trimmed = entry.trim()
    if (!trimmed) continue
    const match = /^commands::([a-z0-9_]+(?:::[a-z0-9_]+)*)::([a-z][a-z0-9_]*)$/.exec(trimmed)
    if (match) registeredEntries.push({ modPath: match[1], name: match[2] })
    else unrecognized.push(trimmed)
  }
  if (unrecognized.length) {
    throw new Error(`Unrecognized tauri::generate_handler! entries (expected commands::<path>::<name>): ${unrecognized.join(', ')}`)
  }
  const registered = registeredEntries.map((entry) => entry.name).sort()

  // TypeScript command-name mappings: support single quotes, double quotes, and
  // no-interpolation template literals.
  const mapped = [...stripComments(mapping).matchAll(/:\s*(?:'([a-z][a-z0-9_]*)'|"([a-z][a-z0-9_]*)"|`([a-z][a-z0-9_]*)`)/g)]
    .map((match) => match[1] ?? match[2] ?? match[3])
    .sort()

  function duplicates(values) {
    return [...new Set(values.filter((value, index) => values.indexOf(value) !== index))]
  }

  const registeredDuplicates = duplicates(registered)
  const mappedDuplicates = duplicates(mapped)
  const registeredSet = new Set(registered)
  const mappedSet = new Set(mapped)
  const missing = registered.filter((command) => !mappedSet.has(command))
  const extra = mapped.filter((command) => !registeredSet.has(command))

  if (registeredDuplicates.length || mappedDuplicates.length || missing.length || extra.length) {
    const details = [
      registeredDuplicates.length ? `Duplicate Rust registrations: ${registeredDuplicates.join(', ')}` : '',
      mappedDuplicates.length ? `Duplicate TypeScript mappings: ${mappedDuplicates.join(', ')}` : '',
      missing.length ? `Missing TypeScript mappings: ${missing.join(', ')}` : '',
      extra.length ? `Unregistered TypeScript mappings: ${extra.join(', ')}` : '',
    ].filter(Boolean)
    throw new Error(details.join('\n'))
  }

  // Validate Rust command parameter names against frontend invoke payload keys
  // whenever the command modules and desktop invoke layer are present.
  const hasCommandsDir = existsSync(commandsDir)
  const hasDesktopFile = existsSync(desktopPath)
  if (hasCommandsDir !== hasDesktopFile) {
    throw new Error(
      `Incomplete command contract workspace: commandsDir=${hasCommandsDir}, desktopPath=${hasDesktopFile}`,
    )
  }
  if (hasCommandsDir && hasDesktopFile) {
    const rustFileCache = new Map()
    const rustSignatures = new Map()
    const payloadErrors = []

    for (const { modPath, name } of registeredEntries) {
      const filePath = await resolveRustCommandFile(commandsDir, modPath)
      if (!filePath) {
        payloadErrors.push(`Could not find Rust module file for commands::${modPath}::${name}`)
        continue
      }
      if (!rustFileCache.has(filePath)) {
        rustFileCache.set(filePath, await readFile(filePath, 'utf8'))
      }
      const signature = extractRustCommandParams(rustFileCache.get(filePath), name)
      if (!signature) {
        payloadErrors.push(`Could not find #[tauri::command] fn ${name} in ${filePath}`)
        continue
      }
      rustSignatures.set(name, signature)
    }

    const desktopSource = await readFile(desktopPath, 'utf8')
    const symbolMap = parseCommandSymbolMap(mapping)
    const calls = extractFrontendInvokeCalls(desktopSource, symbolMap)

    for (const call of calls) {
      const sig = rustSignatures.get(call.command)
      if (!sig) continue
      const allowedKeys = new Set([...sig.expectedKeys, ...sig.channelKeys])
      const requiredKeys = [...sig.requiredKeys, ...sig.channelKeys]

      for (const branch of call.branches) {
        if (sig.isRawRequest) {
          if (branch.kind === 'none') {
            payloadErrors.push(`${call.command}: expects raw binary Request payload, but frontend passed no payload`)
          } else if (branch.kind === 'object') {
            payloadErrors.push(`${call.command}: expects raw binary Request payload, but frontend passed object keys [${branch.keys.join(', ')}]`)
          }
          continue
        }

        if (sig.expectedKeys.length === 0 && sig.channelKeys.length === 0) {
          if (branch.kind !== 'none') {
            const detail = branch.kind === 'object'
              ? `{ ${branch.keys.join(', ')} }`
              : branch.expr
            payloadErrors.push(`${call.command}: Rust handler takes no payload parameters, but frontend passed ${detail}`)
          }
          continue
        }

        if (branch.kind === 'none') {
          if (requiredKeys.length > 0) {
            payloadErrors.push(`${call.command}: missing required payload key(s) [${requiredKeys.join(', ')}]`)
          }
          continue
        }

        if (branch.kind === 'raw') {
          payloadErrors.push(`${call.command}: expected object payload with keys [${[...allowedKeys].join(', ')}], but frontend passed non-object expression \`${branch.expr}\``)
          continue
        }

        const unexpected = branch.keys.filter((key) => !allowedKeys.has(key))
        const missingRequired = requiredKeys.filter((key) => !branch.keys.includes(key))
        if (unexpected.length > 0) {
          payloadErrors.push(`${call.command}: unexpected payload key(s) [${unexpected.join(', ')}] (expected subset of [${[...allowedKeys].join(', ')}])`)
        }
        if (missingRequired.length > 0) {
          payloadErrors.push(`${call.command}: missing required payload key(s) [${missingRequired.join(', ')}] (passed [${branch.keys.join(', ')}])`)
        }
      }
    }

    if (payloadErrors.length > 0) {
      throw new Error(`Desktop command payload contract failed:\n${payloadErrors.map((err) => `  - ${err}`).join('\n')}`)
    }
  }

  const generated = [
    '// Generated from tauri::generate_handler!. Do not edit.',
    'export const REGISTERED_DESKTOP_COMMANDS = [',
    ...registered.map((command) => `  '${command}',`),
    '] as const',
    '',
    'export type RegisteredDesktopCommand = (typeof REGISTERED_DESKTOP_COMMANDS)[number]',
    '',
  ].join('\n')

  // Atomic write: write to a same-directory temp file first, then rename over the
  // target. A crash/disk-full mid-write leaves the previous output intact instead of
  // truncating it.
  async function writeAtomic(filePath, content) {
    const tmp = `${filePath}.tmp-${process.pid}`
    await writeFile(tmp, content)
    await rename(tmp, filePath)
  }

  let existing
  try {
    existing = (await readFile(outputPath, 'utf8')).replaceAll('\r\n', '\n')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (existing === generated) {
    return { status: 'unchanged', count: registered.length }
  }
  if (write) {
    await writeAtomic(outputPath, generated)
    return { status: 'generated', count: registered.length }
  }
  throw new Error('Desktop command manifest is stale; run npm run generate:commands')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dirname, '..')
  const write = process.argv.includes('--write')
  const result = await validateCommandContracts(root, { write })
  if (result.status === 'unchanged') {
    console.log('Desktop command contract passed (' + result.count + ' commands)')
  } else {
    console.log('Generated ' + result.count + ' desktop command names')
  }
}
