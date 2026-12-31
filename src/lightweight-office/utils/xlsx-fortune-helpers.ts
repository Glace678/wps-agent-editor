import { formatSsfValue } from './xlsx-ssf'

/**
 * English locale font index table matching `@fortune-sheet/core`'s
 * `locale({ lang: 'en' }).fontarray`.
 */
export const FORTUNE_EN_FONT_ARRAY = [
  'Times New Roman',
  'Arial',
  'Tahoma',
  'Verdana',
] as const

/**
 * Standalone equivalent of `@fortune-sheet/core`'s `update(fmt, v)` number/date
 * formatter without pulling the Fortune Sheet runtime into XLSX workers.
 */
export function formatFortuneValue(fmt: string | number, value: unknown): string {
  return formatSsfValue(fmt, value)
}

export interface RewriteFormulaSheetNamesOptions {
  requireLeadingEquals?: boolean
  deletedSheetNames?: ReadonlySet<string> | readonly string[] | null
}

const SHEET_NAME_SIMPLE_RE = /^[\p{L}_][\p{L}\p{N}_.]*$/u
const SHEET_NAME_CELL_A1_RE = /^[A-Za-z]{1,3}[0-9]+$/
const SHEET_NAME_CELL_R1C1_RE = /^[Rr]\d*[Cc]\d*$/
const SHEET_NAME_BOOL_RE = /^(?:TRUE|FALSE)$/i
const FORMULA_IDENT_STICKY_RE = /[\p{L}_][\p{L}\p{N}_.]*/uy
const FORMULA_IDENT_PREV_RE = /[\p{L}\p{N}_.\]!$]/u
const FORMULA_REF_TARGET_STICKY_RE =
  /(?:\$?[A-Za-z]{1,3}\$?\d+:\$?[A-Za-z]{1,3}\$?\d+|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d+:\$?\d+|\$?[A-Za-z]{1,3}\$?\d+)(?![\p{L}\p{N}_.])|#(?:REF!|NAME\?|VALUE!|DIV\/0!|N\/A|NUM!|NULL!)|[\p{L}_\\][\p{L}\p{N}_.]*/uy

function needsSheetNameQuotes(name: string): boolean {
  return !(
    SHEET_NAME_SIMPLE_RE.test(name)
    && !SHEET_NAME_CELL_A1_RE.test(name)
    && !SHEET_NAME_CELL_R1C1_RE.test(name)
    && !SHEET_NAME_BOOL_RE.test(name)
  )
}

function formatSheetNameForFormula(name: string): string {
  if (!needsSheetNameQuotes(name)) {
    return name
  }
  return `'${name.replace(/'/g, "''")}'`
}

function formatSheetSpanForFormula(startName: string, endName: string): string {
  if (!needsSheetNameQuotes(startName) && !needsSheetNameQuotes(endName)) {
    return `${startName}:${endName}`
  }
  return `'${startName.replace(/'/g, "''")}:${endName.replace(/'/g, "''")}'`
}

function parseQuotedSheetToken(
  formula: string,
  startIdx: number,
): { unescaped: string; closed: boolean; endIdx: number } {
  const len = formula.length
  let j = startIdx + 1
  let unescaped = ''
  let closed = false
  while (j < len) {
    if (formula.charAt(j) === "'") {
      if (j + 1 < len && formula.charAt(j + 1) === "'") {
        unescaped += "'"
        j += 2
      } else {
        j += 1
        closed = true
        break
      }
    } else {
      unescaped += formula.charAt(j)
      j += 1
    }
  }
  return {
    unescaped,
    closed,
    endIdx: j,
  }
}

function parseSecondarySheetBeforeBang(
  formula: string,
  startIdx: number,
): { name: string; bangIdx: number } | null {
  const len = formula.length
  if (startIdx >= len) {
    return null
  }
  if (formula.charAt(startIdx) === "'") {
    const q = parseQuotedSheetToken(formula, startIdx)
    if (
      q.closed
      && q.endIdx < len
      && formula.charAt(q.endIdx) === '!'
      && formula.charAt(q.endIdx + 1) !== '='
    ) {
      return {
        name: q.unescaped,
        bangIdx: q.endIdx,
      }
    }
    return null
  }
  FORMULA_IDENT_STICKY_RE.lastIndex = startIdx
  const match = FORMULA_IDENT_STICKY_RE.exec(formula)
  if (match) {
    const endIdx = startIdx + match[0].length
    if (endIdx < len && formula.charAt(endIdx) === '!' && formula.charAt(endIdx + 1) !== '=') {
      return {
        name: match[0],
        bangIdx: endIdx,
      }
    }
  }
  return null
}

function buildRenamedSheetLookup(
  renamedSheets: ReadonlyMap<string, string> | Record<string, string> | null | undefined,
): Map<string, string> {
  const lookup = new Map<string, string>()
  if (!renamedSheets) {
    return lookup
  }
  if (renamedSheets instanceof Map) {
    renamedSheets.forEach((newName, oldName) => {
      if (
        typeof oldName === 'string'
        && typeof newName === 'string'
        && oldName.length > 0
        && newName.length > 0
        && oldName !== newName
      ) {
        lookup.set(oldName.toLowerCase(), newName)
      }
    })
  } else if (typeof renamedSheets === 'object') {
    for (const [oldName, newName] of Object.entries(renamedSheets)) {
      if (
        typeof oldName === 'string'
        && typeof newName === 'string'
        && oldName.length > 0
        && newName.length > 0
        && oldName !== newName
      ) {
        lookup.set(oldName.toLowerCase(), newName)
      }
    }
  }
  return lookup
}

function consumeFormulaRefTarget(formula: string, startIdx: number): number {
  FORMULA_REF_TARGET_STICKY_RE.lastIndex = startIdx
  const targetMatch = FORMULA_REF_TARGET_STICKY_RE.exec(formula)
  return targetMatch ? startIdx + targetMatch[0].length : startIdx
}

function buildDeletedSheetLookup(
  deletedSheetNames: ReadonlySet<string> | readonly string[] | null | undefined,
): Set<string> {
  const lookup = new Set<string>()
  if (!deletedSheetNames) {
    return lookup
  }
  for (const name of deletedSheetNames) {
    if (typeof name === 'string' && name.length > 0) {
      lookup.add(name.toLowerCase())
    }
  }
  return lookup
}

/**
 * Pure standalone equivalent of `@fortune-sheet/core`'s `rewriteFormulaSheetNames`.
 * Rewrites single-sheet (`OldName!` / `'Old Name'!`) and 3D cross-sheet
 * (`Start:End!` / `'Start:End'!`) prefixes while preserving string literals,
 * quote escaping, and `!=` operators.
 */
export function rewriteFormulaSheetNames(
  formula: string,
  renamedSheets: ReadonlyMap<string, string> | Record<string, string> | null | undefined,
  options?: RewriteFormulaSheetNamesOptions,
): string {
  const requireLeadingEquals = Boolean(options?.requireLeadingEquals)
  if (typeof formula !== 'string' || formula.length === 0 || formula.indexOf('!') === -1) {
    return formula
  }
  if (requireLeadingEquals && (formula.length <= 1 || formula.charAt(0) !== '=')) {
    return formula
  }
  const renamedByLower = buildRenamedSheetLookup(renamedSheets)
  const deletedByLower = buildDeletedSheetLookup(options?.deletedSheetNames)
  if (renamedByLower.size === 0 && deletedByLower.size === 0) {
    return formula
  }
  const len = formula.length
  let out = ''
  let changed = false
  let i = 0
  while (i < len) {
    const ch = formula.charAt(i)
    if (ch === '"') {
      const strStart = i
      i += 1
      while (i < len) {
        if (formula.charAt(i) === '"') {
          if (i + 1 < len && formula.charAt(i + 1) === '"') {
            i += 2
          } else {
            i += 1
            break
          }
        } else {
          i += 1
        }
      }
      out += formula.slice(strStart, i)
      continue
    }
    if (ch === "'") {
      const qStart = i
      const qTok = parseQuotedSheetToken(formula, i)
      i = qTok.endIdx
      if (qTok.closed && i < len && formula.charAt(i) === '!' && formula.charAt(i + 1) !== '=') {
        const colonIdx = qTok.unescaped.indexOf(':')
        if (
          colonIdx > 0
          && qTok.unescaped.indexOf(':', colonIdx + 1) === -1
          && qTok.unescaped.charAt(0) !== '['
        ) {
          const qStartSheet = qTok.unescaped.slice(0, colonIdx)
          const qEndSheet = qTok.unescaped.slice(colonIdx + 1)
          if (qEndSheet.length > 0) {
            const nextQStart = renamedByLower.get(qStartSheet.toLowerCase())
            const nextQEnd = renamedByLower.get(qEndSheet.toLowerCase())
            if (nextQStart !== undefined || nextQEnd !== undefined) {
              out += `${formatSheetSpanForFormula(nextQStart ?? qStartSheet, nextQEnd ?? qEndSheet)}!`
              changed = true
            } else {
              out += formula.slice(qStart, i + 1)
            }
            i += 1
            continue
          }
        }
        const qLower = qTok.unescaped.toLowerCase()
        if (deletedByLower.has(qLower)) {
          out += '#REF!'
          changed = true
          i = consumeFormulaRefTarget(formula, i + 1)
          continue
        }
        const replacement = renamedByLower.get(qLower)
        if (replacement !== undefined) {
          out += `${formatSheetNameForFormula(replacement)}!`
          changed = true
        } else {
          out += formula.slice(qStart, i + 1)
        }
        i += 1
      } else if (
        qTok.closed
        && i < len
        && formula.charAt(i) === ':'
        && qTok.unescaped.indexOf(':') === -1
        && qTok.unescaped.charAt(0) !== '['
      ) {
        const secondAfterQuoted = parseSecondarySheetBeforeBang(formula, i + 1)
        if (secondAfterQuoted) {
          const nextSplitStart = renamedByLower.get(qTok.unescaped.toLowerCase())
          const nextSplitEnd = renamedByLower.get(secondAfterQuoted.name.toLowerCase())
          if (nextSplitStart !== undefined || nextSplitEnd !== undefined) {
            out += `${formatSheetSpanForFormula(
              nextSplitStart ?? qTok.unescaped,
              nextSplitEnd ?? secondAfterQuoted.name,
            )}!`
            changed = true
          } else {
            out += formula.slice(qStart, secondAfterQuoted.bangIdx + 1)
          }
          i = secondAfterQuoted.bangIdx + 1
        } else {
          out += formula.slice(qStart, i)
        }
      } else {
        out += formula.slice(qStart, i)
      }
      continue
    }
    if (i === 0 || !FORMULA_IDENT_PREV_RE.test(formula.charAt(i - 1))) {
      FORMULA_IDENT_STICKY_RE.lastIndex = i
      const match = FORMULA_IDENT_STICKY_RE.exec(formula)
      if (match) {
        const ident = match[0]
        const nextIdx = i + ident.length
        if (
          nextIdx < len
          && formula.charAt(nextIdx) === '!'
          && formula.charAt(nextIdx + 1) !== '='
        ) {
          const identLower = ident.toLowerCase()
          if (deletedByLower.has(identLower)) {
            out += '#REF!'
            changed = true
            i = consumeFormulaRefTarget(formula, nextIdx + 1)
          } else {
            const nextSingle = renamedByLower.get(identLower)
            if (nextSingle !== undefined) {
              out += `${formatSheetNameForFormula(nextSingle)}!`
              changed = true
            } else {
              out += `${ident}!`
            }
            i = nextIdx + 1
          }
        } else if (nextIdx < len && formula.charAt(nextIdx) === ':') {
          const secondAfterIdent = parseSecondarySheetBeforeBang(formula, nextIdx + 1)
          if (secondAfterIdent) {
            const nextSpanStart = renamedByLower.get(ident.toLowerCase())
            const nextSpanEnd = renamedByLower.get(secondAfterIdent.name.toLowerCase())
            if (nextSpanStart !== undefined || nextSpanEnd !== undefined) {
              out += `${formatSheetSpanForFormula(
                nextSpanStart ?? ident,
                nextSpanEnd ?? secondAfterIdent.name,
              )}!`
              changed = true
            } else {
              out += formula.slice(i, secondAfterIdent.bangIdx + 1)
            }
            i = secondAfterIdent.bangIdx + 1
          } else {
            out += ident
            i = nextIdx
          }
        } else {
          out += ident
          i = nextIdx
        }
        continue
      }
    }
    out += ch
    i += 1
  }
  return changed ? out : formula
}
