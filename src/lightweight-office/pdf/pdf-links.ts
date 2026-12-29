const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

/**
 * Validates and normalizes an external PDF link URI.
 * Only `http:`, `https:`, and `mailto:` schemes are permitted; `javascript:`,
 * `file:`, `data:`, and control-character-bearing URIs are rejected.
 */
export function normalizeSafePdfExternalUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) return null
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
    const recipient = trimmed.slice('mailto:'.length).trim()
    if (recipient.length === 0) return null
    return parsed.href
  }
  if (!parsed.hostname) return null
  return parsed.href
}

export function isSafePdfExternalUrl(raw: string): boolean {
  return normalizeSafePdfExternalUrl(raw) !== null
}

/**
 * Opens a validated external PDF link via the desktop host opener (for http/https)
 * or browser handler (for mailto: and web-mode fallback).
 */
export async function openSafePdfExternalUrl(
  raw: string,
  openDesktopUrl?: (url: string) => Promise<unknown>,
): Promise<boolean> {
  const safeUrl = normalizeSafePdfExternalUrl(raw)
  if (!safeUrl) return false
  const parsed = new URL(safeUrl)
  if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && openDesktopUrl) {
    try {
      await openDesktopUrl(safeUrl)
      return true
    } catch {
      // Fall back to window.open when running outside Tauri desktop.
    }
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(safeUrl, '_blank', 'noopener,noreferrer')
    return true
  }
  return false
}
