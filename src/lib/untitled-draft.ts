/**
 * Helpers for shell-managed untitled text/Markdown draft tabs.
 *
 * Uses a single-colon virtual identifier (`untitled:draft-<uuid>.(txt|md)`)
 * with no path separators so:
 * - `normalizePath` / `pathKey` / `isSamePath` treat every draft as distinct
 *   on both POSIX and Windows runtimes.
 * - `getDocKind` resolves drafts to `'text'`.
 * - `getParentDirectoryPath` returns `null` (no synthetic directory in dialogs).
 * - Session persistence, file grants, and desktop open-file sync can reliably
 *   filter out unsaved drafts via `isUntitledDraftPath`.
 */

export type TextDraftFormat = 'plain' | 'markdown'

const UNTITLED_DRAFT_PREFIX = 'untitled:draft-'

export function createUntitledDraftPath(format: TextDraftFormat = 'plain'): string {
  const ext = format === 'markdown' ? 'md' : 'txt'
  return `${UNTITLED_DRAFT_PREFIX}${crypto.randomUUID()}.${ext}`
}

export function isUntitledDraftPath(path: string | null | undefined): path is string {
  return typeof path === 'string' && path.startsWith(UNTITLED_DRAFT_PREFIX)
}

export function getUntitledDraftFormat(path: string | null | undefined): TextDraftFormat | null {
  if (!isUntitledDraftPath(path)) return null
  return /\.(?:md|markdown)$/i.test(path) ? 'markdown' : 'plain'
}
