import type { PresentationEditOperation, PresentationEditRequest, PresentationEditResult } from '@/types/presentation'
import { copyBinaryData, resolvePresentationSavePath } from './presentation-viewer-constants'

/** One opening of one document. Even opening the same path again creates a different owner. */
export class PresentationFileSession {
  bytes: ArrayBuffer | null = null
  private target: string
  private generation = 0
  private active = false
  private edits = 0
  private tail = Promise.resolve()

  constructor(readonly path: string) {
    this.target = resolvePresentationSavePath(path)
  }

  open() { this.active = true }

  close() {
    this.active = false
    this.generation++
    this.bytes = null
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
  ): Promise<string | null> {
    return this.enqueue(async (current) => {
      const buffer = this.bytes
      if (!buffer) return null
      const path = await selectTarget(this.target)
      if (!path || !current()) return null
      await write(path, buffer)
      if (!current()) return null
      this.target = path
      saved(path)
      return path
    })
  }
}
