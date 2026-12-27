import type { FileStatInfo } from '@/types/generated/FileStatInfo'
import type { PresentationEditOperation, PresentationEditRequest, PresentationEditResult } from '@/types/presentation'
import { copyBinaryData, resolvePresentationSavePath } from './presentation-viewer-constants'
import { checkSaveConflict, readFileBaselineStat, type FileBaselineStat } from './save-conflict'

export interface PresentationSaveOptions {
  stat?: (path: string) => Promise<FileStatInfo>
  confirm?: (message: string) => boolean
  conflictMessage?: string
  selectSaveAsTarget?: (suggestedPath: string) => Promise<string | null>
  reload?: (path: string) => Promise<{ bytes: ArrayBuffer; baselineStat: FileBaselineStat | null }>
  onReloaded?: (path: string) => void
}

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

  constructor(readonly path: string) {
    this.target = resolvePresentationSavePath(path)
  }

  get targetPath(): string {
    return this.target
  }

  get hasSavedTarget(): boolean {
    return this.savedToTarget
  }

  setBaselineStat(stat: FileBaselineStat | null) {
    this.baselineStat = stat ? { size: stat.size, modifiedAt: stat.modifiedAt } : null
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
        this.bytes = copyBinaryData(result.data)
        changed(result)
      }
      return result
    }, () => { this.edits--; busy(this.edits > 0) })
  }

  save(
    selectTarget: (suggestedPath: string) => Promise<string | null>,
    write: (path: string, buffer: ArrayBuffer) => Promise<void>,
    saved: (path: string) => void,
    options?: PresentationSaveOptions,
  ): Promise<string | null> {
    return this.enqueue(async (current) => {
      const buffer = this.bytes
      if (!buffer) return null

      let forceSaveAs = false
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
        if (decision === 'reload') {
          if (!options.reload) return null
          const reloaded = await options.reload(this.target)
          if (!current()) return null
          this.bytes = reloaded.bytes
          this.baselineStat = reloaded.baselineStat
          options.onReloaded?.(this.target)
          return this.target
        }
        if (decision === 'save-as') {
          forceSaveAs = true
        }
      }

      const path = forceSaveAs && options?.selectSaveAsTarget
        ? await options.selectSaveAsTarget(this.target)
        : await selectTarget(this.target)
      if (!path || !current()) return null
      await write(path, buffer)
      if (!current()) return null
      this.target = path
      this.savedToTarget = true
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
