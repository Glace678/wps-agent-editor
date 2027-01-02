const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const PERCENT_ENCODED_CONTROL_CHAR_RE = /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i
const EMAIL_ADDRESS_RE = /^[A-Z0-9.!#$%&'*+=^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/i
const MAILTO_QUERY_KEY_RE = /^[A-Za-z0-9._-]+$/
const BLOCKED_MAILTO_QUERY_KEYS = new Set(['attach', 'attachment'])

function isValidMailtoUri(trimmed: string, parsed: URL): boolean {
  if (parsed.hostname.length > 0) {
    return false
  }
  const rest = trimmed.slice('mailto:'.length)
  if (rest.startsWith('//')) {
    return false
  }
  const queryIndex = rest.indexOf('?')
  const recipientsRaw = queryIndex === -1 ? rest : rest.slice(0, queryIndex)
  if (recipientsRaw.trim().length === 0) {
    return false
  }
  for (const rawRecipient of recipientsRaw.split(',')) {
    const recipient = rawRecipient.trim()
    if (!EMAIL_ADDRESS_RE.test(recipient)) {
      return false
    }
  }
  if (queryIndex !== -1) {
    const queryRaw = rest.slice(queryIndex + 1)
    if (queryRaw.length === 0) {
      return false
    }
    for (const param of queryRaw.split('&')) {
      if (param.length === 0) {
        return false
      }
      const eqIndex = param.indexOf('=')
      const key = eqIndex === -1 ? param : param.slice(0, eqIndex)
      if (!MAILTO_QUERY_KEY_RE.test(key) || BLOCKED_MAILTO_QUERY_KEYS.has(key.toLowerCase())) {
        return false
      }
    }
  }
  return true
}

/**
 * Validates and normalizes an external PDF link URI.
 * Only `http:`, `https:`, and strictly validated `mailto:` schemes are permitted;
 * `javascript:`, `file:`, `data:`, control-character-bearing URIs (raw or
 * percent-encoded), authority-bearing `mailto://`, and dangerous mailto headers
 * (`attach`/`attachment`) are rejected.
 */
export function normalizeSafePdfExternalUrl(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (
    trimmed.length === 0
    || CONTROL_CHAR_RE.test(trimmed)
    || PERCENT_ENCODED_CONTROL_CHAR_RE.test(trimmed)
  ) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    return null
  }
  if (parsed.protocol === 'mailto:') {
    if (!isValidMailtoUri(trimmed, parsed)) {
      return null
    }
    return parsed.href
  }
  if (!parsed.hostname) {
    return null
  }
  return parsed.href
}

export function isSafePdfExternalUrl(raw: string): boolean {
  return normalizeSafePdfExternalUrl(raw) !== null
}

/**
 * Opens a validated external PDF link via the desktop host opener when
 * `openDesktopUrl` is supplied (desktop Tauri mode), or via `window.open`
 * in pure web mode.
 */
export async function openSafePdfExternalUrl(
  raw: string,
  openDesktopUrl?: (url: string) => Promise<unknown>,
): Promise<boolean> {
  const safeUrl = normalizeSafePdfExternalUrl(raw)
  if (!safeUrl) {
    return false
  }
  if (openDesktopUrl) {
    try {
      await openDesktopUrl(safeUrl)
      return true
    } catch {
      return false
    }
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(safeUrl, '_blank', 'noopener,noreferrer')
    return true
  }
  return false
}
