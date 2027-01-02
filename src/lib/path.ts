/**
 * Shared path string helpers for the desktop shell.
 *
 * Frozen contract: these functions are imported by two review shards (platform
 * layer and components/stores layer). Do not change the signatures below.
 * All functions are pure string utilities with no desktop/tauri dependency, so
 * platform/, stores/ and components/ may all import them.
 */

function hostPlatform(): string {
  if (typeof navigator === 'undefined') return ''
  // Prefer the non-deprecated Client Hints API; fall back to navigator.platform
  // (browsers without UA Client Hints, and the WebView2 defaults in some configs).
  const modern = (navigator as Navigator & {
    userAgentData?: { platform?: string }
  }).userAgentData?.platform
  return (modern ?? navigator.platform ?? '').toLowerCase()
}

function isWindowsRuntime(): boolean {
  return hostPlatform().startsWith('win')
}

/**
 * Last path component. Both `/` and `\` are treated as separators; trailing
 * separators and empty segments are ignored (e.g. `a/b/` → `b`).
 */
export function baseName(path: string): string {
  const segments = path.split(/[/\\]/).filter(Boolean)
  return segments.length > 0 ? segments[segments.length - 1] : ''
}

/**
 * Lowercase extension without the leading dot. Hidden files (e.g. `.gitignore`)
 * and extension-less names return `''`.
 */
export function extensionOf(path: string): string {
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return ''
  return name.slice(dot + 1).toLowerCase()
}

/**
 * Backslashes → forward slashes; repeated interior separators collapsed to one;
 * trailing slashes stripped from non-root paths (POSIX `/` and Windows drive
 * roots like `C:/` keep their root slash, while UNC share roots converge to
 * `//server/share`). Windows verbatim prefixes (`\\?\C:\...` and `\\?\UNC\...`)
 * are stripped before UNC detection so verbatim and ordinary paths normalize
 * identically, while non-drive device namespaces (`\\?\Volume{...}\`) and
 * leading UNC prefixes (`\\host` or `//host`) keep their leading `//` so UNC
 * share paths never collide with POSIX root paths.
 */
export function normalizePath(path: string): string {
  const stripped = path
    .replace(/^(?:\\\\|\/\/)\?(?:\\|\/)UNC(?:\\|\/)/i, '//')
    .replace(/^(?:\\\\|\/\/)\?(?:\\|\/)([a-z]:(?:\\|\/|$))/i, '$1')
  const isUnc = /^(?:\\\\|\/\/)[^\\/]/.test(stripped)
  const collapsed = stripped.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  const withPrefix = isUnc ? `/${collapsed}` : collapsed
  if (withPrefix === '/' || /^[a-z]:\/$/i.test(withPrefix)) {
    return withPrefix
  }
  return withPrefix.replace(/\/+$/, '')
}

/**
 * Stable key for path equality and dedup (grant lookup, file sessions).
 * Separators are normalized first. Case folding is bound to the runtime
 * platform: Windows runtimes fold; other runtimes — including macOS, whose
 * volumes may legitimately be case-sensitive — do not. This is the single
 * key implementation shared by the grant table and every comparison
 * (wps_10 C2).
 */
export function pathKey(path: string): string {
  const normalized = normalizePath(path)
  return isWindowsRuntime() ? normalized.toLowerCase() : normalized
}

/**
 * Compare two paths for equality via {@link pathKey}. On Windows runtimes the
 * comparison is case-insensitive; on other runtimes it is case-sensitive.
 */
export function isSamePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b)
}

/** Parent for the file tree. Drive and UNC share roots are never made drive-relative. */
export function parentDirectory(value: string, windows: boolean): string | null {
  if (!value) return null
  if (!windows) {
    const path = value.replace(/\/+$/, '')
    const index = path.lastIndexOf('/')
    return index < 0 ? null : path.slice(0, index) || '/'
  }
  const path = value.replace(/\//g, '\\')
  const root = /^(?:\\\\\?\\UNC\\[^\\]+\\[^\\]+(?:\\|$)|\\\\\?\\[a-z]:\\|[a-z]:\\|\\\\[^\\]+\\[^\\]+(?:\\|$))/i.exec(path)?.[0]
  if (!root) return null
  const base = root.endsWith('\\') ? root : root + '\\'
  const parts = path.slice(root.length).split('\\').filter(Boolean)
  if (!parts.length) return null
  parts.pop()
  return base + parts.join('\\')
}
