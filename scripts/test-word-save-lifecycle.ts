import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AppError } from '../src/platform/app-error'
import { desktopApi } from '../src/platform/desktop'
import { configureTauriBindings } from '../src/platform/transport'
import { getExtension, saveFileBuffer } from '../src/lightweight-office/utils/file-io'
import { resolveSavePathForWord } from '../src/lightweight-office/utils/doc-compat'
import {
  isFileConflictError,
  registerSaveConflictDialogHandler,
  resolveFileConflictChoice,
  toSaveBaseline,
  type FileBaselineStat,
  type SaveConflictResolution,
} from '../src/lightweight-office/utils/save-conflict'

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const wordEditorSrc = fs.readFileSync(
  path.join(root, 'src', 'lightweight-office', 'editors', 'WordEditor.tsx'),
  'utf8',
)

interface MockWordInstance {
  id: string
  export: (options: { triggerDownload: boolean }) => Promise<Blob>
}

interface HarnessOptions {
  filePath: string
  instance: MockWordInstance
  baselineStat?: FileBaselineStat | null
  confirmConflict?: (message: string) => boolean
  onDirty?: () => void
  onSaveSuccess?: () => void
  setCurrentFile?: (nextPath: string) => void
  setReloadToken?: () => void
}

/**
 * Mirrors WordEditor's registered save lifecycle using the real desktopApi,
 * saveFileBuffer, resolveFileConflictChoice, and resolveSavePathForWord modules.
 */
function createWordSaveHarness(options: HarnessOptions) {
  const instanceRef: { current: MockWordInstance | null } = { current: options.instance }
  const savePathRef = { current: resolveSavePathForWord(options.filePath) }
  const baselineStatRef: { current: FileBaselineStat | null } = { current: options.baselineStat ?? null }
  const saveChainRef = { current: Promise.resolve() }
  const editEpochRef = { current: 0 }

  let dirtyCalls = 0
  let saveSuccessCalls = 0
  let reloadCalls = 0
  const currentFileUpdates: string[] = []

  const markDirty = () => {
    editEpochRef.current += 1
    dirtyCalls += 1
    options.onDirty?.()
  }

  const resetForLoad = (nextFilePath: string) => {
    options.filePath = nextFilePath
    editEpochRef.current = 0
    savePathRef.current = resolveSavePathForWord(nextFilePath)
    baselineStatRef.current = null
  }

  const triggerSave = (mode: 'save' | 'save-as' = 'save') => {
    const filePath = options.filePath
    const instance = instanceRef.current
    if (!instance) return Promise.resolve()
    const save = saveChainRef.current.then(async () => {
      if (instanceRef.current !== instance) return
      const editEpochAtSaveStart = editEpochRef.current
      const blob = await instance.export({ triggerDownload: false })
      if (instanceRef.current !== instance) return

      let target = savePathRef.current
      const isLegacySource = ['doc', 'odt'].includes(getExtension(filePath))
      if (
        mode === 'save-as'
        || !desktopApi.files.getGrantId(target)
        || (isLegacySource && target === resolveSavePathForWord(filePath))
      ) {
        const defaultName = target.split(/[/\\]/).pop() || 'document.docx'
        const selected = await desktopApi.files.selectSaveFile(defaultName)
        if (instanceRef.current !== instance) return
        if (!selected) {
          if (mode === 'save-as') return
          throw new Error('Operation cancelled')
        }
        target = selected.path
      }
      const bytes = await blob.arrayBuffer()
      if (instanceRef.current !== instance) return
      const expectedBaseline = target === filePath ? toSaveBaseline(baselineStatRef.current) : undefined
      try {
        await saveFileBuffer(target, bytes, expectedBaseline ? { expectedBaseline } : undefined)
      } catch (error) {
        if (!isFileConflictError(error) || !expectedBaseline) {
          throw error
        }
        const choice = await resolveFileConflictChoice({
          fileName: target.split(/[/\\]/).pop() || target,
          filePath: target,
          confirm: (message) => (options.confirmConflict ? options.confirmConflict(message) : true),
          conflictMessage: 'externalSaveConflict',
        })
        if (instanceRef.current !== instance) return
        if (choice === 'overwrite') {
          await saveFileBuffer(target, bytes, { forceOverwrite: true })
        } else if (choice === 'reload') {
          saveSuccessCalls += 1
          options.onSaveSuccess?.()
          reloadCalls += 1
          options.setReloadToken?.()
          return
        } else if (choice === 'save-as') {
          const defaultName = target.split(/[/\\]/).pop() || 'document.docx'
          const selected = await desktopApi.files.selectSaveFile(defaultName)
          if (instanceRef.current !== instance) return
          if (!selected) {
            throw new Error('Operation cancelled')
          }
          target = selected.path
          await saveFileBuffer(target, bytes)
        } else {
          throw new Error('Operation cancelled')
        }
      }
      if (instanceRef.current !== instance) return
      const previousBaselineStat = baselineStatRef.current
      let nextBaselineStat: FileBaselineStat | null = null
      try {
        const nextStat = await desktopApi.files.stat(target)
        if (instanceRef.current !== instance) return
        nextBaselineStat = nextStat.exists ? nextStat : null
      } catch {
        if (instanceRef.current !== instance) return
        nextBaselineStat = null
      }
      if (target !== filePath) {
        if (editEpochRef.current !== editEpochAtSaveStart) {
          baselineStatRef.current = previousBaselineStat
          dirtyCalls += 1
          options.onDirty?.()
          return
        }
        savePathRef.current = target
        baselineStatRef.current = nextBaselineStat
        saveSuccessCalls += 1
        options.onSaveSuccess?.()
        currentFileUpdates.push(target)
        options.setCurrentFile?.(target)
        return
      }
      baselineStatRef.current = nextBaselineStat
      if (editEpochRef.current !== editEpochAtSaveStart) {
        dirtyCalls += 1
        options.onDirty?.()
        return
      }
      saveSuccessCalls += 1
      options.onSaveSuccess?.()
    })
    saveChainRef.current = save.catch(() => undefined)
    return save
  }

  return {
    instanceRef,
    savePathRef,
    baselineStatRef,
    editEpochRef,
    markDirty,
    resetForLoad,
    triggerSave,
    get dirtyCalls() { return dirtyCalls },
    get saveSuccessCalls() { return saveSuccessCalls },
    get reloadCalls() { return reloadCalls },
    currentFileUpdates,
  }
}

function statSyntheticFile(filePath: string) {
  if (!fs.existsSync(filePath)) {
    return {
      exists: false,
      size: 0,
      modifiedAt: 0,
      createdAt: 0,
      extension: getExtension(filePath),
    }
  }
  const st = fs.statSync(filePath)
  return {
    exists: true,
    size: st.size,
    modifiedAt: Math.round(st.mtimeMs),
    createdAt: Math.round(st.birthtimeMs),
    extension: getExtension(filePath),
  }
}

async function runTests() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'word-save-lifecycle-'))
  const registeredPaths = new Set<string>()
  const grantToPath = new Map<string, string>()

  const grantPath = (filePath: string, grantId: string) => {
    registeredPaths.add(filePath)
    grantToPath.set(grantId, filePath)
    desktopApi.files.registerGrant({ path: filePath, grantId })
  }

  let selectSaveHandler: (defaultName?: string) => Promise<{ path: string; grantId: string } | null> = async () => null
  let writeHook: ((targetPath: string, bytes: Uint8Array) => Promise<void>) | null = null
  const statCalls: string[] = []
  const selectSaveCalls: Array<string | undefined> = []

  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<T> => {
      if (command === 'files_stat') {
        const req = args as { path: string; grantId?: string }
        statCalls.push(req.path)
        if (!req.grantId || grantToPath.get(req.grantId) !== req.path) {
          throw new Error(`Ungranted stat probe on ${req.path}`)
        }
        return statSyntheticFile(req.path) as T
      }
      if (command === 'files_select_save_file') {
        const req = (args ?? {}) as { defaultName?: string }
        selectSaveCalls.push(req.defaultName)
        const chosen = await selectSaveHandler(req.defaultName)
        if (chosen) {
          registeredPaths.add(chosen.path)
          grantToPath.set(chosen.grantId, chosen.path)
        }
        return chosen as T
      }
      if (command === 'documents_save_binary') {
        const grantId = options?.headers?.['x-wae-grant-id']
        const targetPath = grantId ? grantToPath.get(grantId) : undefined
        if (!targetPath) throw new Error('Missing grant for binary save')
        const forceOverwrite = options?.headers?.['x-wae-force-overwrite'] === 'true'
        const expectedModifiedAt = options?.headers?.['x-wae-expected-modified-at']
        const expectedSize = options?.headers?.['x-wae-expected-size']
        if (!forceOverwrite && expectedModifiedAt !== undefined && expectedSize !== undefined) {
          const currentStat = statSyntheticFile(targetPath)
          if (
            !currentStat.exists
            || currentStat.size !== Number(expectedSize)
            || currentStat.modifiedAt !== Number(expectedModifiedAt)
          ) {
            throw new AppError({
              code: 'file-conflict',
              message: 'File was modified externally since it was loaded',
            })
          }
        }
        const bytes = args as Uint8Array
        if (writeHook) await writeHook(targetPath, bytes)
        fs.writeFileSync(targetPath, bytes)
        return undefined as T
      }
      throw new Error(`Unexpected Tauri command: ${command}`)
    },
  })

  try {
    // 1. Source-level contract checks on WordEditor.tsx (INV-9 + fallback fixes).
    {
      assert.doesNotMatch(
        wordEditorSrc,
        /\bcheckSaveConflict\b/,
        'WordEditor must not run legacy pre-write checkSaveConflict',
      )
      assert.match(
        wordEditorSrc,
        /resolveFileConflictChoice\(/,
        'WordEditor must delegate backend file-conflict to resolveFileConflictChoice',
      )
      assert.match(
        wordEditorSrc,
        /const saveChainRef = useRef<Promise<void>>\(Promise\.resolve\(\)\)/,
        'WordEditor must declare saveChainRef promise queue',
      )
      assert.match(
        wordEditorSrc,
        /saveChainRef\.current = save\.catch\(\(\) => undefined\)/,
        'WordEditor must reset saveChainRef tail on rejection',
      )
      assert.match(
        wordEditorSrc,
        /const dirtyStateRef = useRef\(createWordDirtyState\(\)\)/,
        'WordEditor must declare unified dirtyStateRef tracker',
      )
      assert.match(
        wordEditorSrc,
        /dirtyStateRef\.current\.consumeEditorUpdate\([\s\S]*?onDirtyRef\.current\(\)/,
        'WordEditor must track edits via dirtyStateRef when marking dirty',
      )
      assert.match(
        wordEditorSrc,
        /const saveEpoch = dirtyStateRef\.current\.captureSaveEpoch\(\)[\s\S]*?instance\.export\(/,
        'WordEditor must capture saveEpoch before instance.export',
      )
      assert.match(
        wordEditorSrc,
        /if \(dirtyStateRef\.current\.completeSave\(saveEpoch\)\)\s*\{\s*onSaveSuccess\(target\)\s*\}\s*else\s*\{\s*onDirtyRef\.current\(\)\s*\}/,
        'WordEditor must call onDirtyRef.current() instead of onSaveSuccess() when edits occurred in-flight',
      )
      assert.match(
        wordEditorSrc,
        /if \(!selected\)[\s\S]*?throw new Error\(t\('errors\.cancelled'\)\)/,
        'WordEditor must throw errors.cancelled when Save As is cancelled',
      )
      assert.doesNotMatch(
        wordEditorSrc,
        /resolveUniqueWordSavePath/,
        'WordEditor must not call resolveUniqueWordSavePath to probe ungranted paths',
      )

      // Post-write Save As ref guards: savePathRef and baselineStatRef must not drift on in-flight edits.
      const postWriteStart = wordEditorSrc.indexOf('await saveFileBuffer(target, bytes)')
      const postWriteEnd = wordEditorSrc.indexOf('saveChainRef.current = save.catch', postWriteStart)
      assert.ok(postWriteStart > 0 && postWriteEnd > postWriteStart, 'WordEditor must contain post-write save section')
      const postWriteSection = wordEditorSrc.slice(postWriteStart, postWriteEnd)
      assert.match(
        postWriteSection,
        /const previousBaselineStat = baselineStatRef\.current[\s\S]*?desktopApi\.files\.stat\(target\)/,
        'WordEditor must snapshot previousBaselineStat before post-save stat(target)',
      )
      assert.match(
        postWriteSection,
        /nextStat\.exists \? nextStat : null/,
        'WordEditor must normalize missing post-save stat to null',
      )
      assert.match(
        postWriteSection,
        /if \(!isSamePath\(target, filePath\)\)[\s\S]*?if \(dirtyStateRef\.current\.hasEditsSince\(saveEpoch\)\)[\s\S]*?baselineStatRef\.current = previousBaselineStat[\s\S]*?onDirtyRef\.current\(\)[\s\S]*?return/,
        'WordEditor must restore previousBaselineStat and return early on Save As in-flight edits',
      )
      const hasEditsIdx = postWriteSection.indexOf('dirtyStateRef.current.hasEditsSince(saveEpoch)')
      const savePathAssignIdx = postWriteSection.indexOf('savePathRef.current = target')
      const setCurrentFileIdx = postWriteSection.indexOf('setCurrentFile(target)')
      assert.ok(hasEditsIdx > 0, 'WordEditor must check hasEditsSince(saveEpoch) in Save As branch')
      assert.ok(
        savePathAssignIdx > hasEditsIdx,
        'savePathRef.current = target must occur only after hasEditsSince(saveEpoch) early return',
      )
      assert.ok(
        setCurrentFileIdx > savePathAssignIdx,
        'setCurrentFile(target) must follow savePathRef.current = target',
      )
    }

    // 2. Concurrent saves serialize strictly and a rejected save does not block the next save.
    {
      const docxPath = path.join(tempDir, 'serialized.docx')
      fs.writeFileSync(docxPath, 'initial')
      grantPath(docxPath, 'grant-serialized')
      const initialStat = statSyntheticFile(docxPath)

      const timeline: string[] = []
      const firstExportGate = createDeferred()
      let exportCount = 0

      const harness = createWordSaveHarness({
        filePath: docxPath,
        baselineStat: initialStat,
        instance: {
          id: 'doc-1',
          export: async () => {
            exportCount += 1
            const seq = exportCount
            timeline.push(`export-start:${seq}`)
            if (seq === 1) {
              await firstExportGate.promise
            }
            timeline.push(`export-end:${seq}`)
            return new Blob([`payload-${seq}`])
          },
        },
      })

      writeHook = async (_target, bytes) => {
        timeline.push(`write:${new TextDecoder().decode(bytes)}`)
      }

      const save1 = harness.triggerSave()
      const save2 = harness.triggerSave()
      await Promise.resolve()
      assert.deepEqual(timeline, ['export-start:1'], 'second save must wait while first save is in flight')

      firstExportGate.resolve()
      await Promise.all([save1, save2])

      assert.deepEqual(timeline, [
        'export-start:1',
        'export-end:1',
        'write:payload-1',
        'export-start:2',
        'export-end:2',
        'write:payload-2',
      ])
      assert.equal(fs.readFileSync(docxPath, 'utf8'), 'payload-2')
      assert.equal(harness.saveSuccessCalls, 2)

      // A rejected save must not poison the queue for a subsequent save.
      let failOnce = true
      writeHook = async () => {
        if (failOnce) {
          failOnce = false
          throw new Error('disk full')
        }
      }
      await assert.rejects(harness.triggerSave(), /disk full/)
      await harness.triggerSave()
      assert.equal(fs.readFileSync(docxPath, 'utf8'), 'payload-4')
      assert.equal(harness.saveSuccessCalls, 3)
      writeHook = null
    }

    // 3. In-flight edits during export or saveFileBuffer preserve dirty state.
    {
      const docxPath = path.join(tempDir, 'inflight-edit.docx')
      fs.writeFileSync(docxPath, 'v0')
      grantPath(docxPath, 'grant-inflight')

      let editDuringExport = true
      let editDuringWrite = false

      const harness = createWordSaveHarness({
        filePath: docxPath,
        baselineStat: statSyntheticFile(docxPath),
        instance: {
          id: 'doc-2',
          export: async () => {
            if (editDuringExport) {
              editDuringExport = false
              harness.markDirty()
            }
            return new Blob(['v1'])
          },
        },
      })

      // Edit during export -> onDirty() called, onSaveSuccess() NOT called.
      await harness.triggerSave()
      assert.equal(harness.saveSuccessCalls, 0, 'in-flight edit during export must not call onSaveSuccess')
      assert.equal(harness.dirtyCalls, 2, 'markDirty + post-save onDirty should keep document dirty')

      // Edit during saveFileBuffer -> onDirty() called, onSaveSuccess() NOT called.
      editDuringWrite = true
      writeHook = async () => {
        if (editDuringWrite) {
          editDuringWrite = false
          harness.markDirty()
        }
      }
      await harness.triggerSave()
      writeHook = null
      assert.equal(harness.saveSuccessCalls, 0, 'in-flight edit during saveFileBuffer must not call onSaveSuccess')
      assert.equal(harness.dirtyCalls, 4)

      // Clean follow-up save -> onSaveSuccess() called and baseline stat updated.
      await harness.triggerSave()
      assert.equal(harness.saveSuccessCalls, 1)
      assert.equal(harness.baselineStatRef.current?.size, 2)

      // Reload/new-file reset clears editEpochRef.
      harness.resetForLoad(docxPath)
      assert.equal(harness.editEpochRef.current, 0)
    }

    // 3b. Save As with in-flight edit preserves savePathRef and baselineStatRef so follow-up save on filePath succeeds without false conflict.
    {
      const originalPath = path.join(tempDir, 'save-as-source.docx')
      const saveAsTarget = path.join(tempDir, 'save-as-copy.docx')
      fs.writeFileSync(originalPath, 'source-v0')
      grantPath(originalPath, 'grant-save-as-source')
      const originalBaseline = statSyntheticFile(originalPath)

      let confirmCalls = 0
      let editDuringSaveAsWrite = true
      let exportSeq = 0
      selectSaveHandler = async () => ({ path: saveAsTarget, grantId: 'grant-save-as-copy' })

      const harness = createWordSaveHarness({
        filePath: originalPath,
        baselineStat: originalBaseline,
        confirmConflict: () => {
          confirmCalls += 1
          return false
        },
        instance: {
          id: 'doc-save-as-inflight',
          export: async () => {
            exportSeq += 1
            return new Blob([exportSeq === 1 ? 'copy-payload-longer-than-source' : 'source-v1-clean'])
          },
        },
      })

      writeHook = async (targetPath) => {
        if (targetPath === saveAsTarget && editDuringSaveAsWrite) {
          editDuringSaveAsWrite = false
          harness.markDirty()
        }
      }

      await harness.triggerSave('save-as')
      writeHook = null

      assert.equal(fs.readFileSync(saveAsTarget, 'utf8'), 'copy-payload-longer-than-source')
      assert.equal(harness.saveSuccessCalls, 0, 'Save As with in-flight edit must not call onSaveSuccess')
      assert.deepEqual(harness.currentFileUpdates, [], 'Save As with in-flight edit must not switch currentFile')
      assert.equal(harness.savePathRef.current, originalPath, 'savePathRef must remain aligned with filePath')
      assert.deepEqual(harness.baselineStatRef.current, originalBaseline, 'baselineStatRef must remain aligned with filePath')

      // Follow-up normal save on originalPath must not falsely detect an external conflict and must write to originalPath.
      await harness.triggerSave('save')
      assert.equal(confirmCalls, 0, 'follow-up save on original filePath must not trigger false conflict confirm')
      assert.equal(fs.readFileSync(originalPath, 'utf8'), 'source-v1-clean')
      assert.equal(harness.saveSuccessCalls, 1)
      assert.equal(harness.savePathRef.current, originalPath)
      assert.equal(harness.baselineStatRef.current?.size, Buffer.byteLength('source-v1-clean'))
    }

    // 4. Cancelled Save As throws errors.cancelled instead of resolving silently.
    {
      const ungrantedDocx = path.join(tempDir, 'ungranted.docx')
      const chosenDocx = path.join(tempDir, 'chosen.docx')
      selectSaveCalls.length = 0
      selectSaveHandler = async () => null

      const harness = createWordSaveHarness({
        filePath: ungrantedDocx,
        instance: {
          id: 'doc-3',
          export: async () => new Blob(['cancel-test']),
        },
      })

      await assert.rejects(harness.triggerSave(), /Operation cancelled/)
      assert.deepEqual(selectSaveCalls, ['ungranted.docx'])
      assert.equal(harness.saveSuccessCalls, 0)
      assert.equal(fs.existsSync(ungrantedDocx), false)

      // Follow-up save after cancellation still runs through the queue cleanly.
      selectSaveHandler = async () => ({ path: chosenDocx, grantId: 'grant-chosen' })
      await harness.triggerSave()
      assert.equal(fs.readFileSync(chosenDocx, 'utf8'), 'cancel-test')
      assert.equal(harness.saveSuccessCalls, 1)
      assert.deepEqual(harness.currentFileUpdates, [chosenDocx])
    }

    // 5. Legacy .doc and .odt saves route through selectSaveFile without ungranted stat probes.
    for (const ext of ['doc', 'odt'] as const) {
      const legacyPath = path.join(tempDir, `legacy-${ext}.${ext}`)
      const derivedDocx = path.join(tempDir, `legacy-${ext}.docx`)
      const chosenDocx = path.join(tempDir, `legacy-${ext}-saved.docx`)
      fs.writeFileSync(legacyPath, `legacy-${ext}-source`)
      fs.writeFileSync(derivedDocx, 'existing-docx-must-not-be-overwritten')
      grantPath(legacyPath, `grant-legacy-${ext}`)

      // Case A: no grant on derived .docx -> routes through selectSaveFile, zero stat probes on derived/candidate paths.
      statCalls.length = 0
      selectSaveCalls.length = 0
      selectSaveHandler = async () => ({ path: chosenDocx, grantId: `grant-saved-${ext}` })

      const harness = createWordSaveHarness({
        filePath: legacyPath,
        baselineStat: statSyntheticFile(legacyPath),
        instance: {
          id: `doc-legacy-${ext}`,
          export: async () => new Blob([`converted-${ext}`]),
        },
      })

      await harness.triggerSave()
      assert.deepEqual(selectSaveCalls, [`legacy-${ext}.docx`])
      assert.deepEqual(statCalls, [chosenDocx], `must only stat saved target for .${ext}, never ungranted candidate paths`)
      assert.equal(fs.readFileSync(chosenDocx, 'utf8'), `converted-${ext}`)
      assert.equal(fs.readFileSync(derivedDocx, 'utf8'), 'existing-docx-must-not-be-overwritten')
      assert.deepEqual(harness.currentFileUpdates, [chosenDocx])
      assert.equal(harness.saveSuccessCalls, 1)

      // Case B: even if derived .docx has a grant, legacy source still routes through selectSaveFile instead of probing " (1).docx".
      grantPath(derivedDocx, `grant-derived-${ext}`)
      statCalls.length = 0
      selectSaveCalls.length = 0
      const chosenDocx2 = path.join(tempDir, `legacy-${ext}-saved-2.docx`)
      selectSaveHandler = async () => ({ path: chosenDocx2, grantId: `grant-saved-2-${ext}` })

      const harnessWithDerivedGrant = createWordSaveHarness({
        filePath: legacyPath,
        baselineStat: statSyntheticFile(legacyPath),
        instance: {
          id: `doc-legacy-granted-${ext}`,
          export: async () => new Blob([`converted-2-${ext}`]),
        },
      })

      await harnessWithDerivedGrant.triggerSave()
      assert.deepEqual(selectSaveCalls, [`legacy-${ext}.docx`])
      assert.deepEqual(statCalls, [chosenDocx2], `must not probe ungranted " (1).docx" candidates for .${ext}`)
      assert.equal(fs.readFileSync(chosenDocx2, 'utf8'), `converted-2-${ext}`)
      assert.equal(fs.readFileSync(derivedDocx, 'utf8'), 'existing-docx-must-not-be-overwritten')
    }

    // 5b. Backend file-conflict drives unified 3-way SaveConfirmDialog (overwrite / save-as / reload / cancel) with 0 legacy confirmDialog calls.
    {
      const docxPath = path.join(tempDir, 'conflict-4way.docx')
      const saveAsPath = path.join(tempDir, 'conflict-4way-copy.docx')
      fs.writeFileSync(docxPath, 'v0')
      grantPath(docxPath, 'grant-conflict-4way')

      let nextChoice: SaveConflictResolution = 'cancel'
      let dialogCalls = 0
      let legacyConfirmCalls = 0
      const unregister = registerSaveConflictDialogHandler(async () => {
        dialogCalls += 1
        return nextChoice
      })
      try {
        let exportCount = 0
        const harness = createWordSaveHarness({
          filePath: docxPath,
          baselineStat: statSyntheticFile(docxPath),
          confirmConflict: () => {
            legacyConfirmCalls += 1
            return false
          },
          instance: {
            id: 'doc-conflict-4way',
            export: async () => {
              exportCount += 1
              return new Blob([`local-word-${exportCount}`])
            },
          },
        })

        // External edit on disk
        fs.writeFileSync(docxPath, 'external-word-change-longer')

        // Cancel: aborts save, does not open Save As, keeps original disk file intact
        nextChoice = 'cancel'
        selectSaveCalls.length = 0
        await assert.rejects(() => harness.triggerSave(), /Operation cancelled/)
        assert.equal(dialogCalls, 1)
        assert.equal(legacyConfirmCalls, 0)
        assert.equal(selectSaveCalls.length, 0, 'cancel must not trigger Save As')
        assert.equal(fs.readFileSync(docxPath, 'utf8'), 'external-word-change-longer')

        // Save As: writes local content to new path, leaves external file untouched, does not re-export
        nextChoice = 'save-as'
        selectSaveHandler = async () => ({ path: saveAsPath, grantId: 'grant-conflict-4way-copy' })
        const exportsBeforeSaveAs = exportCount
        await harness.triggerSave()
        assert.equal(dialogCalls, 2)
        assert.equal(legacyConfirmCalls, 0)
        assert.equal(exportCount, exportsBeforeSaveAs + 1, 'Save As retry must reuse exported bytes')
        assert.equal(fs.readFileSync(docxPath, 'utf8'), 'external-word-change-longer')
        assert.equal(fs.readFileSync(saveAsPath, 'utf8'), `local-word-${exportCount}`)

        // Reload: discards local edits and triggers reload
        const reloadHarness = createWordSaveHarness({
          filePath: docxPath,
          baselineStat: { size: 2, modifiedAt: 1 },
          confirmConflict: () => {
            legacyConfirmCalls += 1
            return false
          },
          instance: {
            id: 'doc-conflict-reload',
            export: async () => new Blob(['local-discarded']),
          },
        })
        nextChoice = 'reload'
        await reloadHarness.triggerSave()
        assert.equal(dialogCalls, 3)
        assert.equal(legacyConfirmCalls, 0)
        assert.equal(reloadHarness.reloadCalls, 1)

        // Overwrite: retries with forceOverwrite: true and updates disk & baseline
        const overwriteHarness = createWordSaveHarness({
          filePath: docxPath,
          baselineStat: { size: 2, modifiedAt: 1 },
          confirmConflict: () => {
            legacyConfirmCalls += 1
            return false
          },
          instance: {
            id: 'doc-conflict-overwrite',
            export: async () => new Blob(['local-overwrite-wins']),
          },
        })
        nextChoice = 'overwrite'
        await overwriteHarness.triggerSave()
        assert.equal(dialogCalls, 4)
        assert.equal(legacyConfirmCalls, 0)
        assert.equal(fs.readFileSync(docxPath, 'utf8'), 'local-overwrite-wins')
        assert.equal(overwriteHarness.saveSuccessCalls, 1)
      } finally {
        unregister()
      }
    }

    // 6. Switching document / unmounting mid-save aborts cleanly without mutating the new document.
    {
      const docxPath = path.join(tempDir, 'switch-mid-save.docx')
      fs.writeFileSync(docxPath, 'original')
      grantPath(docxPath, 'grant-switch')

      const exportGate = createDeferred()
      const harness = createWordSaveHarness({
        filePath: docxPath,
        baselineStat: statSyntheticFile(docxPath),
        instance: {
          id: 'old-doc',
          export: async () => {
            await exportGate.promise
            return new Blob(['stale-write'])
          },
        },
      })

      const staleSave = harness.triggerSave()
      harness.instanceRef.current = {
        id: 'new-doc',
        export: async () => new Blob(['new-doc']),
      }
      exportGate.resolve()
      await staleSave

      assert.equal(fs.readFileSync(docxPath, 'utf8'), 'original', 'stale save must not overwrite file after switch')
      assert.equal(harness.saveSuccessCalls, 0)
      assert.equal(harness.dirtyCalls, 0)
    }

    console.log('word save lifecycle tests passed')
  } finally {
    for (const p of registeredPaths) desktopApi.files.forgetGrant(p)
    configureTauriBindings(undefined)
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

runTests().catch((err) => {
  console.error(err)
  process.exit(1)
})
