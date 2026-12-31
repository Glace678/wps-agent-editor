import { PPT_HISTORY_BUDGETS, resolveCacheBudget } from '@/lib/memory-tier'
import type { FileStatInfo } from '@/types/generated/FileStatInfo'
import type { PresentationEditOperation, PresentationEditRequest, PresentationEditResult } from '@/types/presentation'
import { copyBinaryData, resolvePresentationSavePath } from './presentation-viewer-constants'
import type { SaveDocumentOptions } from '@/types/desktop-api'
import { isSamePath } from '@/lib/path'
import {
  checkSaveConflict,
  isFileConflictError,
  readFileBaselineStat,
  resolveFileConflictChoice,
  toSaveBaseline,
  toSaveDocumentOptions,
  type FileBaselineStat,
} from './save-conflict'

export interface PresentationSaveOptions {
  stat?: (path: string) => Promise<FileStatInfo>
  confirm?: (message: string) => boolean | Promise<boolean>
  conflictMessage?: string
  selectSaveAsTarget?: (suggestedPath: string) => Promise<string | null>
  reload?: (path: string) => Promise<{ bytes: ArrayBuffer; baselineStat: FileBaselineStat | null }>
  onReloaded?: (path: string) => void
}

export interface PresentationHistoryEntry {
  bytes: ArrayBuffer
  slideIndex: number
  slideCount: number
}

export interface PresentationHistoryOptions {
  maxEntries?: number
  maxBytes?: number
}

export const DEFAULT_PRESENTATION_HISTORY_MAX_ENTRIES = PPT_HISTORY_BUDGETS.high.maxEntries
export const DEFAULT_PRESENTATION_HISTORY_MAX_BYTES = PPT_HISTORY_BUDGETS.high.maxBytes

/** One opening of one document. Even opening the same path again creates a different owner. */
export class PresentationFileSession {
  bytes: ArrayBuffer | null = null
  baselineStat: FileBaselineStat | null = null
  private target: string
  private savedToTarget = false
  private generation = 0
  private active = false
  private edits = 0
  private tail = Promise.resolve()
  private history: PresentationHistoryEntry[] = []
  private cursor = -1
  private savedCursor: number | null = null
  private historyBytes = 0
  private currentSlideIndex = 0
  private currentSlideCount = 0
  private readonly maxHistoryEntries: number
  private readonly maxHistoryBytes: number

  constructor(readonly path: string, options?: PresentationHistoryOptions) {
    this.target = resolvePresentationSavePath(path)
    const tierBudget = resolveCacheBudget(PPT_HISTORY_BUDGETS)
    this.maxHistoryEntries = Math.max(2, options?.maxEntries ?? tierBudget.maxEntries)
    this.maxHistoryBytes = Math.max(1, options?.maxBytes ?? tierBudget.maxBytes)
  }

  get historyBudget(): { readonly maxEntries: number; readonly maxBytes: number } {
    return {
      maxEntries: this.maxHistoryEntries,
      maxBytes: this.maxHistoryBytes,
    }
  }

  get targetPath(): string {
    return this.target
  }

  get hasSavedTarget(): boolean {
    return this.savedToTarget
  }

  get canUndo(): boolean {
    return this.cursor > 0
  }

  get canRedo(): boolean {
    return this.cursor >= 0 && this.cursor < this.history.length - 1
  }

  get isDirty(): boolean {
    return this.history.length > 0 && this.cursor !== this.savedCursor
  }

  setBaselineStat(stat: FileBaselineStat | null) {
    this.baselineStat = stat ? { size: stat.size, modifiedAt: stat.modifiedAt } : null
  }

  setSlideState(slideIndex: number, slideCount: number) {
    this.currentSlideIndex = slideIndex
    this.currentSlideCount = slideCount
    const currentEntry = this.cursor >= 0 ? this.history[this.cursor] : undefined
    if (currentEntry) {
      currentEntry.slideIndex = slideIndex
      if (slideCount > 0) currentEntry.slideCount = slideCount
    }
  }

  private resetHistory() {
    this.history = []
    this.cursor = -1
    this.savedCursor = null
    this.historyBytes = 0
    this.currentSlideIndex = 0
    this.currentSlideCount = 0
  }

  private commitSnapshot(
    previousBytes: ArrayBuffer,
    nextBytes: ArrayBuffer,
    slideIndex: number,
    slideCount: number,
  ) {
    if (this.history.length === 0) {
      const baseBytes = copyBinaryData(previousBytes)
      this.history.push({
        bytes: baseBytes,
        slideIndex: this.currentSlideIndex,
        slideCount: this.currentSlideCount,
      })
      this.historyBytes = baseBytes.byteLength
      this.cursor = 0
      this.savedCursor = 0
    }
    if (this.cursor < this.history.length - 1) {
      const removed = this.history.splice(this.cursor + 1)
      for (const entry of removed) this.historyBytes -= entry.bytes.byteLength
      if (this.savedCursor !== null && this.savedCursor > this.cursor) {
        this.savedCursor = null
      }
    }
    this.history.push({ bytes: nextBytes, slideIndex, slideCount })
    this.historyBytes += nextBytes.byteLength
    this.cursor = this.history.length - 1
    this.currentSlideIndex = slideIndex
    this.currentSlideCount = slideCount
    while (
      this.cursor > 0
      && (this.history.length > this.maxHistoryEntries || this.historyBytes > this.maxHistoryBytes)
    ) {
      const evicted = this.history.shift()!
      this.historyBytes -= evicted.bytes.byteLength
      this.cursor -= 1
      if (this.savedCursor !== null) {
        this.savedCursor = this.savedCursor > 0 ? this.savedCursor - 1 : null
      }
    }
  }

  open() { this.active = true }

  close() {
    this.active = false
    this.generation++
    this.bytes = null
    this.baselineStat = null
    this.savedToTarget = false
    this.target = resolvePresentationSavePath(this.path)
    this.edits = 0
    this.tail = Promise.resolve()
    this.resetHistory()
  }

  /** Consumers still receive real exceptions; a failed turn must not poison subsequent work. */
  private enqueue<T>(run: (current: () => boolean) => Promise<T | null>, done?: () => void): Promise<T | null> {
    if (!this.active) return Promise.resolve(null)
    const version = this.generation
    const current = () => this.active && this.generation === version
    const task = this.tail.then(async () => {
      if (!current()) return null
      try {
        const result = await run(current)
        return current() ? result : null
      } catch (error) {
        if (current()) throw error
        return null
      }
    })
    const finish = () => { if (current()) done?.() }
    this.tail = task.then(finish, finish)
    return task
  }

  edit(
    operation: PresentationEditOperation,
    submit: (request: PresentationEditRequest) => Promise<PresentationEditResult>,
    changed: (result: PresentationEditResult) => void,
    busy: (value: boolean) => void,
  ): Promise<PresentationEditResult | null> {
    if (!this.active || !this.bytes) return Promise.resolve(null)
    this.edits++
    busy(true)
    return this.enqueue(async (current) => {
      // Read at the front of the queue, after earlier edits have installed their bytes.
      const input = this.bytes
      if (!input) return null
      const result = await submit({ data: new Uint8Array(input), operation })
      if (!current()) return null
      if (result.data) {
        const nextBytes = copyBinaryData(result.data)
        this.bytes = nextBytes
        this.commitSnapshot(input, nextBytes, result.currentSlideIndex, result.slideCount)
        changed(result)
      }
      return result
    }, () => { this.edits--; busy(this.edits > 0) })
  }

  inspect(
    operation: PresentationEditOperation,
    submit: (request: PresentationEditRequest) => Promise<PresentationEditResult>,
  ): Promise<PresentationEditResult | null> {
    if (!this.active || !this.bytes) return Promise.resolve(null)
    return this.enqueue(async (current) => {
      const input = this.bytes
      if (!input) return null
      const result = await submit({ data: new Uint8Array(input), operation })
      return current() ? result : null
    })
  }

  undo(): Promise<PresentationHistoryEntry | null> {
    if (!this.active) return Promise.resolve(null)
    return this.enqueue(async () => {
      if (!this.canUndo) return null
      this.cursor -= 1
      const entry = this.history[this.cursor]!
      this.bytes = entry.bytes
      this.currentSlideIndex = entry.slideIndex
      this.currentSlideCount = entry.slideCount
      return entry
    })
  }

  redo(): Promise<PresentationHistoryEntry | null> {
    if (!this.active) return Promise.resolve(null)
    return this.enqueue(async () => {
      if (!this.canRedo) return null
      this.cursor += 1
      const entry = this.history[this.cursor]!
      this.bytes = entry.bytes
      this.currentSlideIndex = entry.slideIndex
      this.currentSlideCount = entry.slideCount
      return entry
    })
  }

  save(
    selectTarget: (suggestedPath: string) => Promise<string | null>,
    write: (path: string, buffer: ArrayBuffer, options?: SaveDocumentOptions) => Promise<void>,
    saved: (path: string) => void,
    options?: PresentationSaveOptions,
  ): Promise<string | null> {
    return this.enqueue(async (current) => {
      const buffer = this.bytes
      if (!buffer) return null

      let forceSaveAs = false
      let forceOverwrite = false
      const isUnpromotedLegacy = !this.savedToTarget && this.target !== this.path
      if (
        options?.stat
        && options.confirm
        && options.conflictMessage
        && this.baselineStat
        && !isUnpromotedLegacy
      ) {
        const decision = await checkSaveConflict({
          filePath: this.target,
          baseline: this.baselineStat,
          stat: options.stat,
          confirm: options.confirm,
          conflictMessage: options.conflictMessage,
        })
        if (!current()) return null
        if (decision === 'cancel') {
          return null
        }
        if (decision === 'reload') {
          if (!options.reload) return null
          const reloaded = await options.reload(this.target)
          if (!current()) return null
          this.bytes = reloaded.bytes
          this.baselineStat = reloaded.baselineStat
          this.resetHistory()
          options.onReloaded?.(this.target)
          return this.target
        }
        if (decision === 'overwrite') {
          forceOverwrite = true
        }
        if (decision === 'save-as') {
          forceSaveAs = true
        }
      }

      let path = forceSaveAs && options?.selectSaveAsTarget
        ? await options.selectSaveAsTarget(this.target)
        : await selectTarget(this.target)
      if (!path || !current()) return null
      const isOriginalTarget = !isUnpromotedLegacy && isSamePath(path, this.target)
      const expectedBaseline = !forceOverwrite && isOriginalTarget
        ? toSaveBaseline(this.baselineStat)
        : undefined
      try {
        await write(
          path,
          buffer,
          toSaveDocumentOptions(expectedBaseline, forceOverwrite),
        )
      } catch (error) {
        if (!isFileConflictError(error) || !isOriginalTarget) {
          throw error
        }
        const choice = await resolveFileConflictChoice({
          fileName: path.split(/[/\\]/).pop() || path,
          filePath: path,
          confirm: options?.confirm,
          conflictMessage: options?.conflictMessage,
        })
        if (!current()) {
          return null
        }
        if (choice === 'overwrite') {
          await write(path, buffer, { forceOverwrite: true })
        } else if (choice === 'reload') {
          if (!options?.reload) {
            return null
          }
          const reloaded = await options.reload(this.target)
          if (!current()) {
            return null
          }
          this.bytes = reloaded.bytes
          this.baselineStat = reloaded.baselineStat
          this.resetHistory()
          options.onReloaded?.(this.target)
          return this.target
        } else if (choice === 'save-as') {
          const selected = options?.selectSaveAsTarget
            ? await options.selectSaveAsTarget(this.target)
            : await selectTarget(this.target)
          if (!selected || !current()) {
            return null
          }
          path = selected
          const saveAsExpectedBaseline = !isUnpromotedLegacy && isSamePath(path, this.target)
            ? toSaveBaseline(this.baselineStat)
            : undefined
          await write(
            path,
            buffer,
            saveAsExpectedBaseline ? { expectedBaseline: saveAsExpectedBaseline } : undefined,
          )
        } else {
          return null
        }
      }
      if (!current()) return null
      this.target = path
      this.savedToTarget = true
      if (this.history.length > 0) {
        this.savedCursor = this.cursor
      }
      if (options?.stat) {
        const nextBaseline = await readFileBaselineStat(path, options.stat)
        if (!current()) return null
        this.baselineStat = nextBaseline
      }
      saved(path)
      return path
    })
  }
}
