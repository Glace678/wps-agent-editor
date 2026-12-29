export type { FileStatInfo, FileVersion } from './generated'

/**
 * UI-only file entry projection without IPC capability grant tokens.
 * Wire IPC calls use `GrantedFileEntry` (`src/types/desktop-api.ts`, backed by
 * `src/types/generated/FileEntry.ts` with required `grantId`).
 */
export interface FileEntry {
  name: string
  path: string
  isDirectory: boolean
  size: number
  modifiedAt: number
  extension: string
}

/**
 * UI-only recent file projection without IPC capability grant tokens.
 * Wire IPC calls use `GrantedRecentFile` (`src/types/desktop-api.ts`, backed by
 * `src/types/generated/RecentFile.ts` with required `grantId`).
 */
export interface RecentFile {
  path: string
  name: string
  openedAt: number
}