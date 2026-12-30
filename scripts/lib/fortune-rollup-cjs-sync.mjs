// Shared single-source Rollup ESM -> CJS synchronizer and normalized parity
// gate engine used by @fortune-sheet/core and @fortune-sheet/react.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ESM_EXPORT_LINE_RE = /^export \{\s*(.+?)\s*\};$/
const CJS_EXPORT_LINE_RE = /^exports\.([A-Za-z_$][\w$]*) = ([A-Za-z_$][\w$]*);$/
const IDENT_START_RE = /[A-Za-z_$]/
const IDENT_PART_RE = /[A-Za-z0-9_$]/
const IDENT_WORD_RE = /^[A-Za-z0-9_$]+$/

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'of',
  'new',
  'yield',
  'await',
  'else',
  'do',
])

const DECL_KEYWORDS = new Set(['var', 'let', 'const', 'function'])

function normalizeNewlines(text) {
  return text.replace(/\r\n/g, '\n')
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function canStartRegex(lastToken) {
  if (!lastToken) {
    return true
  }
  if (REGEX_PRECEDING_KEYWORDS.has(lastToken)) {
    return true
  }
  if (
    IDENT_WORD_RE.test(lastToken)
    || lastToken === 'STR'
    || lastToken === 'REGEX'
    || lastToken === ')'
    || lastToken === ']'
    || lastToken === '++'
    || lastToken === '--'
  ) {
    return false
  }
  return true
}

function scanStringLiteral(text, startIndex, quote) {
  let index = startIndex + 1
  const length = text.length
  while (index < length) {
    if (text[index] === '\\') {
      index += 2
      continue
    }
    if (text[index] === quote) {
      return index + 1
    }
    index += 1
  }
  return length
}

function scanRegexLiteral(text, startIndex) {
  let index = startIndex + 1
  const length = text.length
  let inCharClass = false
  while (index < length && text[index] !== '\n') {
    const ch = text[index]
    if (ch === '\\') {
      index += 2
      continue
    }
    if (ch === '[') {
      inCharClass = true
      index += 1
      continue
    }
    if (ch === ']') {
      inCharClass = false
      index += 1
      continue
    }
    if (ch === '/' && !inCharClass) {
      index += 1
      while (index < length && /[a-z]/i.test(text[index])) {
        index += 1
      }
      return index
    }
    index += 1
  }
  return index
}

function isIdentShadowed(scopeStack, ident) {
  for (let i = scopeStack.length - 1; i >= 1; i -= 1) {
    if (scopeStack[i].shadowed.has(ident)) {
      return true
    }
  }
  return false
}

function addVarShadow(scopeStack, ident) {
  for (let i = scopeStack.length - 1; i >= 1; i -= 1) {
    if (scopeStack[i].isFunction) {
      scopeStack[i].shadowed.add(ident)
      return
    }
  }
  if (scopeStack.length > 1) {
    scopeStack[scopeStack.length - 1].shadowed.add(ident)
  }
}

export function parseEsmExports(exportLine) {
  const match = ESM_EXPORT_LINE_RE.exec(exportLine.trim())
  if (!match) {
    throw new Error(`Unable to parse ESM export statement: ${exportLine.slice(0, 120)}`)
  }
  const specifiers = []
  const seenExported = new Set()
  const rawItems = match[1].split(',')
  for (const rawItem of rawItems) {
    const trimmed = rawItem.trim()
    if (!trimmed) {
      continue
    }
    const aliasMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmed)
    let local
    let exported
    if (aliasMatch) {
      local = aliasMatch[1]
      exported = aliasMatch[2]
    } else if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) {
      local = trimmed
      exported = trimmed
    } else {
      throw new Error(`Unsupported ESM export specifier: "${trimmed}"`)
    }
    if (seenExported.has(exported)) {
      throw new Error(`Duplicate ESM export symbol: "${exported}"`)
    }
    seenExported.add(exported)
    specifiers.push({ exported, local })
  }
  return specifiers
}

export function parseCjsExports(lines) {
  const specifiers = []
  const seenExported = new Set()
  for (const line of lines) {
    if (line.length === 0) {
      continue
    }
    const match = CJS_EXPORT_LINE_RE.exec(line)
    if (!match) {
      throw new Error(`Unexpected non-export line in CJS export footer: "${line.slice(0, 120)}"`)
    }
    const exported = match[1]
    const local = match[2]
    if (seenExported.has(exported)) {
      throw new Error(`Duplicate CJS export symbol: "${exported}"`)
    }
    seenExported.add(exported)
    specifiers.push({ exported, local })
  }
  return specifiers
}

function findUniqueLineIndex(lines, predicate, description) {
  const matches = []
  for (let index = 0; index < lines.length; index += 1) {
    if (predicate(lines[index])) {
      matches.push(index)
    }
  }
  if (matches.length === 0) {
    throw new Error(`Anchor not found (${description})`)
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous anchor (${description}): matched ${matches.length} lines (${matches.join(', ')})`)
  }
  return matches[0]
}

export function parsePatchFileSections(patchText) {
  const normalized = normalizeNewlines(patchText)
  const rawSections = normalized.split(/^diff --git /m).slice(1)
  const sectionsByPath = new Map()

  for (const rawSection of rawSections) {
    const lines = rawSection.split('\n')
    const headerMatch = /^a\/(.+?) b\/(.+)$/.exec(lines[0] ?? '')
    if (!headerMatch) {
      continue
    }
    const targetPath = headerMatch[2]
    const hunks = []
    let currentHunk = null

    for (let index = 1; index < lines.length; index += 1) {
      const line = lines[index]
      if (line.startsWith('@@ ')) {
        currentHunk = { header: line, lines: [] }
        hunks.push(currentHunk)
        continue
      }
      if (currentHunk === null) {
        continue
      }
      // Drop trailing empty string created by splitting a trailing newline at EOF/section boundary.
      if (index === lines.length - 1 && line === '') {
        continue
      }
      currentHunk.lines.push(line)
    }

    sectionsByPath.set(targetPath, hunks)
  }

  return sectionsByPath
}

function isEsmExportHunk(hunk) {
  return hunk.lines.some(
    (line) => (line.startsWith('+') || line.startsWith('-')) && line.slice(1).startsWith('export {'),
  )
}

function isCjsExportHunk(hunk) {
  const hasChangedExport = hunk.lines.some(
    (line) => (line.startsWith('+') || line.startsWith('-')) && CJS_EXPORT_LINE_RE.test(line.slice(1)),
  )
  if (hasChangedExport) {
    return true
  }
  return hunk.lines.length > 0 && hunk.lines.every((line) => {
    if (line.length === 0) {
      return true
    }
    return CJS_EXPORT_LINE_RE.test(line.slice(1))
  })
}

function compareExportMaps(esmMap, cjsMap, contextLabel, failures) {
  for (const [exported, local] of esmMap.entries()) {
    if (!cjsMap.has(exported)) {
      failures.push(`${contextLabel}: export "${exported}" exists in ESM but is missing in CJS`)
    } else if (cjsMap.get(exported) !== local) {
      failures.push(
        `${contextLabel}: export "${exported}" binds to "${local}" in ESM but "${cjsMap.get(exported)}" in CJS`,
      )
    }
  }
  for (const [exported] of cjsMap.entries()) {
    if (!esmMap.has(exported)) {
      failures.push(`${contextLabel}: export "${exported}" exists in CJS but is missing in ESM`)
    }
  }
}

function verifyExportHunkPair(hunkIndex, esmHunk, cjsHunk, failures) {
  const esmRemovedExportLines = esmHunk.lines.filter((line) => line.startsWith('-export {'))
  const esmAddedExportLines = esmHunk.lines.filter((line) => line.startsWith('+export {'))

  if (esmRemovedExportLines.length !== 1 || esmAddedExportLines.length !== 1) {
    failures.push(
      `hunk #${hunkIndex}: expected exactly one removed and one added ESM export statement, `
        + `found -${esmRemovedExportLines.length} / +${esmAddedExportLines.length}`,
    )
    return
  }

  let beforeMap
  let afterMap
  try {
    beforeMap = new Map(parseEsmExports(esmRemovedExportLines[0].slice(1)).map((item) => [item.exported, item.local]))
    afterMap = new Map(parseEsmExports(esmAddedExportLines[0].slice(1)).map((item) => [item.exported, item.local]))
  } catch (error) {
    failures.push(`hunk #${hunkIndex}: ${error.message}`)
    return
  }

  const esmAdded = new Map()
  const esmRemoved = new Map()
  for (const [exported, local] of afterMap.entries()) {
    if (!beforeMap.has(exported) || beforeMap.get(exported) !== local) {
      esmAdded.set(exported, local)
    }
  }
  for (const [exported, local] of beforeMap.entries()) {
    if (!afterMap.has(exported) || afterMap.get(exported) !== local) {
      esmRemoved.set(exported, local)
    }
  }

  const cjsAdded = new Map()
  const cjsRemoved = new Map()
  for (const line of cjsHunk.lines) {
    if (!line.startsWith('+') && !line.startsWith('-')) {
      continue
    }
    const content = line.slice(1)
    const match = CJS_EXPORT_LINE_RE.exec(content)
    if (!match) {
      failures.push(`hunk #${hunkIndex}: unexpected CJS export hunk change line: ${JSON.stringify(line)}`)
      return
    }
    const exported = match[1]
    const local = match[2]
    if (line.startsWith('+')) {
      cjsAdded.set(exported, local)
    } else {
      cjsRemoved.set(exported, local)
    }
  }

  compareExportMaps(esmAdded, cjsAdded, `hunk #${hunkIndex} (added exports)`, failures)
  compareExportMaps(esmRemoved, cjsRemoved, `hunk #${hunkIndex} (removed exports)`, failures)
}

export function createFortuneRollupCjsSync(config) {
  const {
    packageName,
    scriptName,
    defaultRoot,
    defaultPatchRel,
    defaultEsmRel,
    defaultCjsRel,
    patchEsmPath,
    patchCjsPath,
    bodyStartAnchor,
    rollupInteropMap,
    expectedEsmImports,
    requiredCjsPreambleLines,
  } = config

  const esmToCjsLookup = new Map(
    rollupInteropMap.map((entry) => [entry.esm, entry.cjs]),
  )

  // Sort CJS patterns longest-first and compile into a single-pass regex so
  // prefix-overlapping symbols (e.g. `core.update` vs `core.updateCell`) never
  // collide and normalization runs in O(n) time.
  const cjsToEsmLookup = new Map(
    rollupInteropMap.map((entry) => [entry.cjs, entry.esm]),
  )
  const sortedCjsPatterns = [...rollupInteropMap]
    .sort((a, b) => b.cjs.length - a.cjs.length)
    .map((entry) => escapeRegExp(entry.cjs))
  const cjsToEsmRegex = new RegExp(
    `(?<![A-Za-z0-9_$])(?:${sortedCjsPatterns.join('|')})(?![A-Za-z0-9_$])`,
    'g',
  )

  function normalizeCjsToEsm(text) {
    return text.replace(cjsToEsmRegex, (matched) => cjsToEsmLookup.get(matched) ?? matched)
  }

  function transformEsmBodyToCjs(esmBody) {
    const chunks = []
    let index = 0
    const length = esmBody.length
    let lastToken = ''
    const templateBraceDepths = []
    const scopeStack = [{ isFunction: true, shadowed: new Set() }]
    let pendingFnState = null
    let paramParenDepth = 0
    let pendingFnParams = null

    while (index < length) {
      const ch = esmBody[index]

      // Resume template literal segment when closing an interpolation `}`.
      if (ch === '}' && templateBraceDepths.length > 0) {
        const topIndex = templateBraceDepths.length - 1
        if (templateBraceDepths[topIndex] === 0) {
          templateBraceDepths.pop()
          chunks.push('}')
          index += 1
          while (index < length) {
            const tplChar = esmBody[index]
            if (tplChar === '\\') {
              chunks.push(esmBody.slice(index, index + 2))
              index += 2
              continue
            }
            if (tplChar === '`') {
              chunks.push('`')
              index += 1
              lastToken = 'STR'
              break
            }
            if (tplChar === '$' && esmBody[index + 1] === '{') {
              chunks.push('${')
              index += 2
              templateBraceDepths.push(0)
              lastToken = '${'
              break
            }
            chunks.push(tplChar)
            index += 1
          }
          continue
        }
        templateBraceDepths[topIndex] -= 1
        if (scopeStack.length > 1) {
          scopeStack.pop()
        }
        chunks.push('}')
        lastToken = '}'
        index += 1
        continue
      }

      if (ch === '{' && templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] += 1
        if (pendingFnState === 'after-params') {
          scopeStack.push({ isFunction: true, shadowed: pendingFnParams ?? new Set() })
          pendingFnState = null
          pendingFnParams = null
        } else {
          scopeStack.push({ isFunction: false, shadowed: new Set() })
        }
        chunks.push('{')
        lastToken = '{'
        index += 1
        continue
      }

      // Line comment.
      if (ch === '/' && esmBody[index + 1] === '/') {
        const newlinePos = esmBody.indexOf('\n', index + 2)
        const end = newlinePos === -1 ? length : newlinePos
        chunks.push(esmBody.slice(index, end))
        index = end
        continue
      }

      // Block comment.
      if (ch === '/' && esmBody[index + 1] === '*') {
        const closePos = esmBody.indexOf('*/', index + 2)
        if (closePos === -1) {
          chunks.push(esmBody.slice(index))
          break
        }
        chunks.push(esmBody.slice(index, closePos + 2))
        index = closePos + 2
        continue
      }

      // Single- or double-quoted string literal.
      if (ch === '"' || ch === "'") {
        const end = scanStringLiteral(esmBody, index, ch)
        chunks.push(esmBody.slice(index, end))
        lastToken = 'STR'
        index = end
        continue
      }

      // Template literal (supports nested `${...}` expressions).
      if (ch === '`') {
        chunks.push('`')
        index += 1
        let enteredInterpolation = false
        while (index < length) {
          const tplChar = esmBody[index]
          if (tplChar === '\\') {
            chunks.push(esmBody.slice(index, index + 2))
            index += 2
            continue
          }
          if (tplChar === '`') {
            chunks.push('`')
            index += 1
            lastToken = 'STR'
            break
          }
          if (tplChar === '$' && esmBody[index + 1] === '{') {
            chunks.push('${')
            index += 2
            templateBraceDepths.push(0)
            lastToken = '${'
            enteredInterpolation = true
            break
          }
          chunks.push(tplChar)
          index += 1
        }
        if (enteredInterpolation) {
          continue
        }
        continue
      }

      // RegExp literal.
      if (ch === '/' && canStartRegex(lastToken)) {
        const end = scanRegexLiteral(esmBody, index)
        chunks.push(esmBody.slice(index, end))
        lastToken = 'REGEX'
        index = end
        continue
      }

      // Identifier.
      if (IDENT_START_RE.test(ch)) {
        let end = index + 1
        while (end < length && IDENT_PART_RE.test(esmBody[end])) {
          end += 1
        }
        const ident = esmBody.slice(index, end)
        let lookahead = end
        while (lookahead < length && (esmBody[lookahead] === ' ' || esmBody[lookahead] === '\t')) {
          lookahead += 1
        }
        const nextChar = esmBody[lookahead] ?? ''
        const isPropAccess = lastToken === '.'
        const isObjectKey = nextChar === ':' && (lastToken === '{' || lastToken === ',' || lastToken === '')
        const isDeclaration = DECL_KEYWORDS.has(lastToken)
        const isFnParam = pendingFnState === 'in-params'
          && paramParenDepth === 1
          && (lastToken === '(' || lastToken === ',')

        if (ident === 'function' && !isPropAccess && !isObjectKey) {
          pendingFnState = 'after-function'
          pendingFnParams = null
        } else if (isFnParam && esmToCjsLookup.has(ident)) {
          pendingFnParams.add(ident)
        } else if (isDeclaration && esmToCjsLookup.has(ident)) {
          if (lastToken === 'var') {
            addVarShadow(scopeStack, ident)
          } else if (scopeStack.length > 1) {
            scopeStack[scopeStack.length - 1].shadowed.add(ident)
          }
        }

        const shadowed = isIdentShadowed(scopeStack, ident)
        if (!isPropAccess && !isObjectKey && !isDeclaration && !isFnParam && !shadowed && esmToCjsLookup.has(ident)) {
          chunks.push(esmToCjsLookup.get(ident))
        } else {
          chunks.push(ident)
        }
        lastToken = ident
        index = end
        continue
      }

      // Track function parameter lists and block/function scopes.
      if (ch === '(') {
        if (pendingFnState === 'after-function') {
          pendingFnState = 'in-params'
          paramParenDepth = 1
          pendingFnParams = new Set()
        } else if (pendingFnState === 'in-params') {
          paramParenDepth += 1
        }
      } else if (ch === ')') {
        if (pendingFnState === 'in-params') {
          paramParenDepth -= 1
          if (paramParenDepth === 0) {
            pendingFnState = 'after-params'
          }
        }
      } else if (ch === '{') {
        if (pendingFnState === 'after-params') {
          scopeStack.push({ isFunction: true, shadowed: pendingFnParams ?? new Set() })
          pendingFnState = null
          pendingFnParams = null
        } else {
          scopeStack.push({ isFunction: false, shadowed: new Set() })
        }
      } else if (ch === '}') {
        if (scopeStack.length > 1) {
          scopeStack.pop()
        }
      } else if (
        pendingFnState === 'after-params'
        && ch !== ' '
        && ch !== '\t'
        && ch !== '\r'
        && ch !== '\n'
      ) {
        pendingFnState = null
        pendingFnParams = null
      }

      // Postfix/prefix increment & decrement tokens for regex disambiguation.
      if (ch === '+' && esmBody[index + 1] === '+') {
        chunks.push('++')
        lastToken = '++'
        index += 2
        continue
      }
      if (ch === '-' && esmBody[index + 1] === '-') {
        chunks.push('--')
        lastToken = '--'
        index += 2
        continue
      }

      chunks.push(ch)
      if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
        lastToken = ch
      }
      index += 1
    }

    return chunks.join('')
  }

  function verifyPatchParity(patchText) {
    const failures = []
    const sections = parsePatchFileSections(patchText)
    const esmHunks = sections.get(patchEsmPath)
    const cjsHunks = sections.get(patchCjsPath)

    if (!esmHunks) {
      failures.push(`patch is missing section for ${patchEsmPath}`)
    }
    if (!cjsHunks) {
      failures.push(`patch is missing section for ${patchCjsPath}`)
    }
    if (failures.length > 0) {
      return { ok: false, failures, businessHunks: 0, exportHunks: 0 }
    }

    if (esmHunks.length !== cjsHunks.length) {
      failures.push(
        `hunk count mismatch: ${patchEsmPath} has ${esmHunks.length} hunks, `
          + `but ${patchCjsPath} has ${cjsHunks.length} hunks`,
      )
      return { ok: false, failures, businessHunks: 0, exportHunks: 0 }
    }

    let businessHunks = 0
    let exportHunks = 0

    for (let hunkIndex = 0; hunkIndex < esmHunks.length; hunkIndex += 1) {
      const esmHunk = esmHunks[hunkIndex]
      const cjsHunk = cjsHunks[hunkIndex]
      const esmIsExport = isEsmExportHunk(esmHunk)
      const cjsIsExport = isCjsExportHunk(cjsHunk)

      if (esmIsExport && cjsIsExport) {
        exportHunks += 1
        verifyExportHunkPair(hunkIndex, esmHunk, cjsHunk, failures)
        continue
      }

      if (esmIsExport !== cjsIsExport) {
        failures.push(
          `hunk #${hunkIndex}: export hunk mismatch (ESM isExport=${esmIsExport}, CJS isExport=${cjsIsExport})`,
        )
        continue
      }

      businessHunks += 1
      const maxLines = Math.max(esmHunk.lines.length, cjsHunk.lines.length)
      for (let lineIndex = 0; lineIndex < maxLines; lineIndex += 1) {
        const esmLine = esmHunk.lines[lineIndex]
        const rawCjsLine = cjsHunk.lines[lineIndex]
        const normalizedCjsLine = rawCjsLine === undefined ? undefined : normalizeCjsToEsm(rawCjsLine)
        if (esmLine !== normalizedCjsLine) {
          failures.push(
            `hunk #${hunkIndex} (${esmHunk.header}) differs at hunk line ${lineIndex + 1}:\n`
              + `    ESM: ${JSON.stringify(esmLine)}\n`
              + `    CJS(normalized): ${JSON.stringify(normalizedCjsLine)}`,
          )
          break
        }
      }
    }

    return {
      ok: failures.length === 0,
      failures,
      businessHunks,
      exportHunks,
    }
  }

  function verifyInstalledParity(esmText, cjsText) {
    const failures = []
    const esmLines = normalizeNewlines(esmText).split('\n')
    const cjsLines = normalizeNewlines(cjsText).split('\n')

    let esmBodyStart
    let cjsBodyStart
    let esmExportIndex
    let cjsExportStart
    try {
      esmBodyStart = findUniqueLineIndex(
        esmLines,
        (line) => line === bodyStartAnchor,
        'ESM body start',
      )
      cjsBodyStart = findUniqueLineIndex(
        cjsLines,
        (line) => line === bodyStartAnchor,
        'CJS body start',
      )
      esmExportIndex = findUniqueLineIndex(
        esmLines,
        (line) => ESM_EXPORT_LINE_RE.test(line),
        'ESM export statement',
      )
      cjsExportStart = cjsLines.findIndex((line) => CJS_EXPORT_LINE_RE.test(line))
      if (cjsExportStart === -1) {
        throw new Error('Anchor not found (CJS export block start)')
      }
    } catch (error) {
      return { ok: false, failures: [`installed parity anchor error: ${error.message}`] }
    }

    const esmBodyLines = esmLines.slice(esmBodyStart, esmExportIndex)
    const cjsBodyLines = cjsLines.slice(cjsBodyStart, cjsExportStart)

    if (esmBodyLines.length !== cjsBodyLines.length) {
      failures.push(
        `installed body line count mismatch: ESM has ${esmBodyLines.length} lines, CJS has ${cjsBodyLines.length} lines`,
      )
    } else {
      for (let offset = 0; offset < esmBodyLines.length; offset += 1) {
        const esmLine = esmBodyLines[offset]
        const normalizedCjsLine = normalizeCjsToEsm(cjsBodyLines[offset])
        if (esmLine !== normalizedCjsLine) {
          failures.push(
            `installed body differs at ESM L${esmBodyStart + offset + 1} / CJS L${cjsBodyStart + offset + 1}:\n`
              + `    ESM: ${JSON.stringify(esmLine)}\n`
              + `    CJS(normalized): ${JSON.stringify(normalizedCjsLine)}`,
          )
          break
        }
      }
    }

    try {
      const esmExports = parseEsmExports(esmLines[esmExportIndex])
      const cjsExports = parseCjsExports(cjsLines.slice(cjsExportStart))
      const esmMap = new Map(esmExports.map((item) => [item.exported, item.local]))
      const cjsMap = new Map(cjsExports.map((item) => [item.exported, item.local]))
      compareExportMaps(esmMap, cjsMap, 'installed exports', failures)
    } catch (error) {
      failures.push(`installed exports parse error: ${error.message}`)
    }

    return {
      ok: failures.length === 0,
      failures,
    }
  }

  function generateCjsFromEsm(esmText, cjsTemplateText) {
    const esmLines = normalizeNewlines(esmText).split('\n')
    const cjsLines = normalizeNewlines(cjsTemplateText).split('\n')

    const esmBodyStart = findUniqueLineIndex(
      esmLines,
      (line) => line === bodyStartAnchor,
      'ESM body start',
    )
    const cjsBodyStart = findUniqueLineIndex(
      cjsLines,
      (line) => line === bodyStartAnchor,
      'CJS body start',
    )
    const esmExportIndex = findUniqueLineIndex(
      esmLines,
      (line) => ESM_EXPORT_LINE_RE.test(line),
      'ESM export statement',
    )
    const cjsExportStart = cjsLines.findIndex((line) => CJS_EXPORT_LINE_RE.test(line))
    if (cjsExportStart === -1) {
      throw new Error('Anchor not found (CJS export block start)')
    }

    // Validate ESM import header strictly so unmapped new imports fail loudly.
    const actualEsmImports = esmLines.slice(0, esmBodyStart).filter((line) => line.trim().length > 0)
    if (actualEsmImports.length !== expectedEsmImports.length) {
      throw new Error(
        `ESM import header changed: expected ${expectedEsmImports.length} import lines, found ${actualEsmImports.length}`,
      )
    }
    for (let index = 0; index < expectedEsmImports.length; index += 1) {
      if (actualEsmImports[index] !== expectedEsmImports[index]) {
        throw new Error(
          `Unexpected ESM import at line ${index + 1}: expected ${JSON.stringify(expectedEsmImports[index])}, `
            + `found ${JSON.stringify(actualEsmImports[index])}`,
        )
      }
    }

    // Validate CJS preamble contains all required Rollup interop bindings.
    const cjsPreambleLines = cjsLines.slice(0, cjsBodyStart)
    const cjsPreambleSet = new Set(cjsPreambleLines)
    for (const requiredLine of requiredCjsPreambleLines) {
      if (!cjsPreambleSet.has(requiredLine)) {
        throw new Error(`CJS template preamble is missing required line: ${JSON.stringify(requiredLine)}`)
      }
    }

    // Validate CJS template footer only contains export assignments (no stray trailing code).
    parseCjsExports(cjsLines.slice(cjsExportStart))

    // Transform ESM body -> CJS body and verify exact round-trip reversibility.
    const esmBody = esmLines.slice(esmBodyStart, esmExportIndex).join('\n')
    const cjsBody = transformEsmBodyToCjs(esmBody)
    const roundTripEsm = normalizeCjsToEsm(cjsBody)
    if (roundTripEsm !== esmBody) {
      throw new Error('ESM -> CJS body transform failed round-trip reversibility verification')
    }

    // Generate CJS export statements deterministically from ESM export statement.
    const esmExports = parseEsmExports(esmLines[esmExportIndex])
    const cjsExportLines = esmExports.map((item) => `exports.${item.exported} = ${item.local};`)

    return `${cjsPreambleLines.join('\n')}\n${cjsBody}\n${cjsExportLines.join('\n')}\n`
  }

  function runParityCheck(rootDir = defaultRoot) {
    const failures = []
    const patchPath = path.join(rootDir, defaultPatchRel)
    const esmPath = path.join(rootDir, defaultEsmRel)
    const cjsPath = path.join(rootDir, defaultCjsRel)

    if (!existsSync(patchPath)) {
      failures.push(`missing patch file: ${defaultPatchRel}`)
    }
    if (!existsSync(esmPath)) {
      failures.push(`missing installed ESM file: ${defaultEsmRel}`)
    }
    if (!existsSync(cjsPath)) {
      failures.push(`missing installed CJS file: ${defaultCjsRel}`)
    }
    if (failures.length > 0) {
      return { ok: false, failures, businessHunks: 0, exportHunks: 0 }
    }

    const patchResult = verifyPatchParity(readFileSync(patchPath, 'utf8'))
    if (!patchResult.ok) {
      for (const failure of patchResult.failures) {
        failures.push(`[patch] ${failure}`)
      }
    }

    const installedResult = verifyInstalledParity(
      readFileSync(esmPath, 'utf8'),
      readFileSync(cjsPath, 'utf8'),
    )
    if (!installedResult.ok) {
      for (const failure of installedResult.failures) {
        failures.push(`[installed] ${failure}`)
      }
    }

    return {
      ok: failures.length === 0,
      failures,
      businessHunks: patchResult.businessHunks,
      exportHunks: patchResult.exportHunks,
    }
  }

  function runSyncWrite(rootDir = defaultRoot) {
    const esmPath = path.join(rootDir, defaultEsmRel)
    const cjsPath = path.join(rootDir, defaultCjsRel)

    if (!existsSync(esmPath)) {
      throw new Error(`missing installed ESM file: ${defaultEsmRel}`)
    }
    if (!existsSync(cjsPath)) {
      throw new Error(`missing installed CJS file: ${defaultCjsRel}`)
    }

    const esmText = readFileSync(esmPath, 'utf8')
    const cjsTemplateText = readFileSync(cjsPath, 'utf8')
    const generatedCjs = generateCjsFromEsm(esmText, cjsTemplateText)

    // Verify generated output before writing to disk.
    const verifyResult = verifyInstalledParity(esmText, generatedCjs)
    if (!verifyResult.ok) {
      throw new Error(`Generated CJS failed parity verification:\n${verifyResult.failures.join('\n')}`)
    }

    const changed = normalizeNewlines(cjsTemplateText) !== generatedCjs
    writeFileSync(cjsPath, generatedCjs, 'utf8')
    return { changed, cjsPath }
  }

  function runSyncCli(argv, rootDir = defaultRoot) {
    const flags = argv.slice(2)
    const isCheck = flags.includes('--check')
    const isWrite = flags.includes('--write')
    const unknownFlags = flags.filter((flag) => flag !== '--check' && flag !== '--write')

    if (unknownFlags.length > 0 || isCheck === isWrite) {
      console.error(`Usage: node scripts/${scriptName} (--check | --write)`)
      process.exit(1)
    }

    const startMs = performance.now()
    if (isCheck) {
      const result = runParityCheck(rootDir)
      const elapsedMs = (performance.now() - startMs).toFixed(1)
      if (!result.ok) {
        console.error(`${packageName} ESM/CJS parity check failed:`)
        for (const failure of result.failures) {
          console.error(`  ✗ ${failure}`)
        }
        process.exit(1)
      }
      const exportHunkLabel = result.exportHunks === 1 ? 'export hunk' : 'export hunks'
      console.log(
        `${packageName} ESM/CJS parity verified `
          + `(${result.businessHunks} business hunks + ${result.exportHunks} ${exportHunkLabel}, ${elapsedMs} ms)`,
      )
      return
    }

    try {
      const { changed } = runSyncWrite(rootDir)
      const elapsedMs = (performance.now() - startMs).toFixed(1)
      const statusLabel = changed ? 'updated' : 'already up-to-date'
      console.log(`${packageName} dist/index.js ${statusLabel} from dist/index.esm.js (${elapsedMs} ms)`)
    } catch (error) {
      console.error(`${packageName} ESM -> CJS sync failed: ${error.message}`)
      process.exit(1)
    }
  }

  return {
    normalizeCjsToEsm,
    transformEsmBodyToCjs,
    parseEsmExports,
    parseCjsExports,
    parsePatchFileSections,
    verifyPatchParity,
    verifyInstalledParity,
    generateCjsFromEsm,
    runParityCheck,
    runSyncWrite,
    runSyncCli,
  }
}
