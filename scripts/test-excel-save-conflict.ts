/**
 * Unit and structural tests for ExcelEditor save conflict checks, post-save
 * baseline stat reset, and Save As state synchronization during in-flight edits.
 *
 * Uses only synthetic temporary files and directories.
 * Run: node --import tsx scripts/test-excel-save-conflict.ts
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkSaveConflict, type FileBaselineStat } from '../src/lightweight-office/utils/save-conflict'
import {
  excelSheetsShareContentReferences,
  fingerprintExcelSheets,
} from '../src/lightweight-office/utils/excel-dirty'
import {
  isXlsxWorkerCancelledError,
  XlsxWorkerClient,
  type XlsxWorkerLike,
} from '../src/lightweight-office/utils/xlsx-worker-client'
import type { XlsxWorkerRequest, XlsxWorkerResponse } from '../src/lightweight-office/utils/xlsx-worker-protocol'
import type { FileStatInfo } from '../src/types/generated/FileStatInfo'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const excelSrc = fs.readFileSync(
  path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'),
  'utf8',
)

function statRealFile(filePath: string): FileStatInfo {
  const extension = path.extname(filePath).slice(1).toLowerCase()
  try {
    const info = fs.statSync(filePath)
    return {
      exists: true,
      size: info.size,
      modifiedAt: Math.trunc(info.mtimeMs),
      createdAt: Math.trunc(info.birthtimeMs),
      extension,
    }
  } catch {
    return {
      exists: false,
      size: 0,
      modifiedAt: 0,
      createdAt: 0,
      extension,
    }
  }
}

function deriveInitialSavePath(filePath: string): string {
  const ext = path.extname(filePath).slice(1).toLowerCase()
  return ext === 'xlsx' || ext === 'csv'
    ? filePath
    : filePath.replace(/\.[^./\\]+$/i, '.xlsx')
}

interface FakeSheet {
  name: string
  id: string
  order: number
  celldata: Array<{ r: number; c: number; v: { v: string; m: string } }>
}

function makeSheet(value: string): FakeSheet[] {
  return [{
    name: 'Sheet1',
    id: 's1',
    order: 0,
    celldata: [{ r: 0, c: 0, v: { v: value, m: value } }],
  }]
}

/**
 * Mirrors ExcelEditor's save handler state machine with injectable fs/dialog
 * hooks so we can exercise every branch against real synthetic temp files.
 */
async function runExcelSaveFlow(opts: {
  filePath: string
  currentFileRef: { current: string }
  savePathRef: { current: string }
  baselineStatRef: { current: FileBaselineStat | null }
  baselineFingerprintRef: { current: string }
  dirtyReportedRef: { current: boolean }
  sheetsRef: { current: FakeSheet[] }
  stat?: (p: string) => Promise<FileStatInfo>
  getGrantId: (p: string) => string | null
  selectSaveFile: (defaultName: string) => Promise<{ path: string } | null>
  confirm?: (message: string) => boolean
  writeFile?: (target: string, content: string) => Promise<void>
  onSaveSuccess: (savedPath?: string) => void
  onDirty: () => void
  setCurrentFile: (target: string) => void
  onReload?: () => void
}): Promise<void> {
  const isCurrent = () => opts.currentFileRef.current === opts.filePath
  const statFn = opts.stat ?? (async (p) => statRealFile(p))
  const decision = await checkSaveConflict({
    filePath: opts.filePath,
    baseline: opts.baselineStatRef.current,
    stat: statFn,
    confirm: opts.confirm ?? (() => false),
    conflictMessage: 'external conflict',
  })
  if (!isCurrent()) throw new Error('cancelled')
  if (decision === 'reload') {
    opts.onSaveSuccess()
    opts.onReload?.()
    return
  }

  let target = opts.savePathRef.current
  const sourceExt = path.extname(opts.filePath).slice(1).toLowerCase()
  const isLegacySource = sourceExt === 'xls' || sourceExt === 'ods'
  if (
    decision === 'save-as'
    || !opts.getGrantId(target)
    || (isLegacySource && target === deriveInitialSavePath(opts.filePath))
  ) {
    const defaultName = target.split(/[/\\]/).pop() || 'workbook.xlsx'
    const selected = await opts.selectSaveFile(defaultName)
    if (!selected || !isCurrent()) throw new Error('cancelled')
    target = selected.path
  }

  const snapshot = opts.sheetsRef.current
  const writtenFingerprint = fingerprintExcelSheets(snapshot as never)
  if (!isCurrent()) throw new Error('cancelled')
  if (opts.writeFile) {
    await opts.writeFile(target, JSON.stringify(snapshot))
  } else {
    fs.writeFileSync(target, JSON.stringify(snapshot), 'utf8')
  }
  if (!isCurrent()) throw new Error('cancelled')

  const previousBaselineStat = opts.baselineStatRef.current
  try {
    const stat = await statFn(target)
    if (!isCurrent()) throw new Error('cancelled')
    opts.baselineStatRef.current = stat.exists ? stat : null
  } catch (statError) {
    if (!isCurrent()) throw statError
    opts.baselineStatRef.current = null
  }

  const latest = opts.sheetsRef.current
  const changed = !latest
    || (!excelSheetsShareContentReferences(snapshot as never, latest as never)
      && fingerprintExcelSheets(latest as never) !== writtenFingerprint)
  opts.dirtyReportedRef.current = changed
  if (changed) {
    if (target !== opts.filePath) {
      opts.baselineStatRef.current = previousBaselineStat
    } else {
      opts.baselineFingerprintRef.current = writtenFingerprint
    }
    opts.onDirty()
    return
  }
  opts.baselineFingerprintRef.current = writtenFingerprint
  if (target !== opts.filePath) {
    opts.savePathRef.current = target
  }
  opts.onSaveSuccess(target)
  if (target !== opts.filePath) opts.setCurrentFile(target)
}

let passed = 0
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

async function main() {
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-excel-save-conflict-'))

try {
  await test('source contract: ExcelEditor checks conflict against filePath, clears baseline on stat error/missing, and aligns savePathRef with setCurrentFile', () => {
    const conflictBlockMatch = excelSrc.match(/checkSaveConflict\(\{[\s\S]*?\}\)/)
    assert.ok(conflictBlockMatch, 'expected checkSaveConflict call in ExcelEditor.tsx')
    assert.doesNotMatch(
      conflictBlockMatch[0],
      /filePath:\s*savePathRef\.current/,
      'checkSaveConflict must not stat savePathRef.current',
    )
    assert.match(
      conflictBlockMatch[0],
      /\bfilePath\b/,
      'checkSaveConflict must stat opened filePath',
    )

    // Keep Save As picker route when derived .xlsx lacks a grant or on first legacy promotion
    assert.match(
      excelSrc,
      /decision === 'save-as'\s*\|\|\s*!desktopApi\.files\.getGrantId\(target\)\s*\|\|\s*\(isLegacySource && target === resolveSavePathForSpreadsheet\(filePath\)\)/,
      'legacy .xls/.ods first promotion must route through Save As even when a folder grant exists',
    )
    assert.match(
      excelSrc,
      /onSaveSuccess:\s*\(savedPath\?:\s*string\)\s*=>\s*void/,
      'ExcelEditorProps.onSaveSuccess must accept optional savedPath',
    )
    assert.match(
      excelSrc,
      /onSaveSuccess\(target\)/,
      'ExcelEditor must propagate target to onSaveSuccess(target)',
    )
    assert.match(
      excelSrc,
      /await desktopApi\.process\.probeDependencies\(\)/,
      'ExcelEditor Retry button must refresh converter dependencies via probeDependencies()',
    )

    // Post-save stat clears baselineStatRef when !stat.exists or stat throws
    const statTryCatch = excelSrc.match(
      /const stat = await desktopApi\.files\.stat\(target\)[\s\S]*?catch \(statError\) \{[\s\S]*?\}/,
    )
    assert.ok(statTryCatch, 'expected post-save stat try/catch in ExcelEditor.tsx')
    assert.match(
      statTryCatch[0],
      /baselineStatRef\.current = stat\.exists \? stat : null/,
      'post-save stat must clear baselineStatRef when stat.exists is false',
    )
    assert.match(
      statTryCatch[0],
      /catch \(statError\)[\s\S]*?baselineStatRef\.current = null/,
      'post-save stat catch must clear stale baselineStatRef.current',
    )

    // savePathRef.current = target must NOT happen before the `if (changed)` early return
    const postWriteStart = excelSrc.indexOf('await saveFileBuffer(wroteTarget, buffer')
    assert.ok(postWriteStart > 0, 'expected saveFileBuffer write call in ExcelEditor.tsx')
    const postWriteSection = excelSrc.slice(
      postWriteStart,
      excelSrc.indexOf('saveChainRef.current = save.catch'),
    )
    const changedReturnIdx = postWriteSection.indexOf('if (changed)')
    const savePathAssignIdx = postWriteSection.indexOf('savePathRef.current = target')
    const setCurrentFileIdx = postWriteSection.indexOf('setCurrentFile(target)')
    assert.ok(changedReturnIdx > 0, 'expected if (changed) branch')
    assert.ok(savePathAssignIdx > changedReturnIdx, 'savePathRef.current = target must occur after if (changed) early return')
    assert.ok(setCurrentFileIdx > savePathAssignIdx, 'setCurrentFile(target) must follow savePathRef.current = target')
  })

  for (const ext of ['xls', 'ods']) {
    await test(`unmodified .${ext} file checks conflict on opened filePath and routes through Save As picker`, async () => {
      const sourcePath = path.join(tmpDir, `legacy-unmodified.${ext}`)
      const derivedTarget = deriveInitialSavePath(sourcePath)
      const pickedTarget = path.join(tmpDir, `converted-${ext}.xlsx`)
      fs.writeFileSync(sourcePath, `synthetic ${ext} content`, 'utf8')
      assert.equal(fs.existsSync(derivedTarget), false, 'derived .xlsx does not exist yet')

      const openStat = statRealFile(sourcePath)
      const statCalls: string[] = []
      let confirmCalled = false
      let pickerDefaultName = ''
      let saveSuccessCalls = 0
      const switchedTo: string[] = []

      const savePathRef = { current: derivedTarget }
      const baselineStatRef: { current: FileBaselineStat | null } = { current: openStat }
      const baselineFingerprintRef = { current: '' }
      const dirtyReportedRef = { current: true }
      const sheetsRef = { current: makeSheet(`v1-${ext}`) }

      await runExcelSaveFlow({
        filePath: sourcePath,
        currentFileRef: { current: sourcePath },
        savePathRef,
        baselineStatRef,
        baselineFingerprintRef,
        dirtyReportedRef,
        sheetsRef,
        stat: async (p) => {
          statCalls.push(p)
          return statRealFile(p)
        },
        getGrantId: () => null,
        selectSaveFile: async (defaultName) => {
          pickerDefaultName = defaultName
          return { path: pickedTarget }
        },
        confirm: () => {
          confirmCalled = true
          return false
        },
        onSaveSuccess: () => { saveSuccessCalls += 1 },
        onDirty: () => { throw new Error('unexpected onDirty') },
        setCurrentFile: (target) => { switchedTo.push(target) },
      })

      assert.equal(statCalls[0], sourcePath, `first stat must check opened .${ext} filePath`)
      assert.equal(confirmCalled, false, 'must not trigger false conflict confirm when derived .xlsx is absent')
      assert.equal(pickerDefaultName, path.basename(derivedTarget), 'Save As picker should suggest derived .xlsx name')
      assert.equal(fs.existsSync(pickedTarget), true, 'converted .xlsx should be written')
      assert.equal(savePathRef.current, pickedTarget)
      assert.deepEqual(switchedTo, [pickedTarget])
      assert.equal(saveSuccessCalls, 1)
      assert.equal(dirtyReportedRef.current, false)
    })

    await test(`externally modified .${ext} file detects conflict on opened filePath`, async () => {
      const sourcePath = path.join(tmpDir, `legacy-modified.${ext}`)
      fs.writeFileSync(sourcePath, 'initial-bytes', 'utf8')
      const openStat = statRealFile(sourcePath)

      // External modification changes size
      fs.writeFileSync(sourcePath, 'externally-modified-content-longer', 'utf8')

      let confirmCalls = 0
      let reloaded = false
      let saveSuccessCalls = 0
      const savePathRef = { current: deriveInitialSavePath(sourcePath) }

      await runExcelSaveFlow({
        filePath: sourcePath,
        currentFileRef: { current: sourcePath },
        savePathRef,
        baselineStatRef: { current: openStat },
        baselineFingerprintRef: { current: '' },
        dirtyReportedRef: { current: true },
        sheetsRef: { current: makeSheet('local') },
        getGrantId: () => null,
        selectSaveFile: async () => { throw new Error('picker should not open on reload') },
        confirm: () => {
          confirmCalls += 1
          return true // reload
        },
        onSaveSuccess: () => { saveSuccessCalls += 1 },
        onDirty: () => {},
        setCurrentFile: () => {},
        onReload: () => { reloaded = true },
      })

      assert.equal(confirmCalls, 1, 'external modification to source file must prompt user')
      assert.equal(reloaded, true)
      assert.equal(saveSuccessCalls, 1)
    })

    await test(`legacy .${ext} file in granted folder with existing sibling .xlsx routes through Save As without overwriting and passes target to onSaveSuccess`, async () => {
      const sourcePath = path.join(tmpDir, `budget-${ext}.${ext}`)
      const siblingXlsx = deriveInitialSavePath(sourcePath)
      const pickedTarget = path.join(tmpDir, `budget-${ext}-promoted.xlsx`)
      fs.writeFileSync(sourcePath, `synthetic ${ext} workbook`, 'utf8')
      fs.writeFileSync(siblingXlsx, 'EXISTING-SIBLING-XLSX-DATA', 'utf8')

      const openStat = statRealFile(sourcePath)
      let pickerCalled = 0
      let pickerDefaultName = ''
      const savedPaths: Array<string | undefined> = []
      const switchedTo: string[] = []

      const savePathRef = { current: siblingXlsx }
      const baselineStatRef: { current: FileBaselineStat | null } = { current: openStat }
      const baselineFingerprintRef = { current: '' }
      const dirtyReportedRef = { current: true }
      const sheetsRef = { current: makeSheet(`promoted-${ext}`) }

      await runExcelSaveFlow({
        filePath: sourcePath,
        currentFileRef: { current: sourcePath },
        savePathRef,
        baselineStatRef,
        baselineFingerprintRef,
        dirtyReportedRef,
        sheetsRef,
        getGrantId: () => 'folder-grant-1',
        selectSaveFile: async (defaultName) => {
          pickerCalled += 1
          pickerDefaultName = defaultName
          return { path: pickedTarget }
        },
        confirm: () => { throw new Error('unexpected external conflict confirm') },
        onSaveSuccess: (savedPath) => { savedPaths.push(savedPath) },
        onDirty: () => { throw new Error('unexpected onDirty') },
        setCurrentFile: (target) => { switchedTo.push(target) },
      })

      assert.equal(pickerCalled, 1, `legacy .${ext} save must open Save As even with a folder grant`)
      assert.equal(pickerDefaultName, path.basename(siblingXlsx))
      assert.equal(
        fs.readFileSync(siblingXlsx, 'utf8'),
        'EXISTING-SIBLING-XLSX-DATA',
        'existing sibling .xlsx must not be silently overwritten',
      )
      assert.equal(fs.existsSync(pickedTarget), true, 'chosen Save As target must be written')
      assert.deepEqual(savedPaths, [pickedTarget], 'onSaveSuccess must receive the saved target path')
      assert.deepEqual(switchedTo, [pickedTarget])
      assert.equal(savePathRef.current, pickedTarget)
    })
  }

  await test('post-save stat error clears stale baselineStatRef without rejecting completed write', async () => {
    const xlsxPath = path.join(tmpDir, 'stat-error.xlsx')
    fs.writeFileSync(xlsxPath, 'v1', 'utf8')
    const initialBaseline = statRealFile(xlsxPath)
    const baselineStatRef: { current: FileBaselineStat | null } = { current: initialBaseline }
    const savePathRef = { current: xlsxPath }
    const baselineFingerprintRef = { current: '' }
    const dirtyReportedRef = { current: true }
    const sheetsRef = { current: makeSheet('updated-content') }

    let statAttempt = 0
    let saveSuccessCalls = 0
    let confirmCalls = 0

    await runExcelSaveFlow({
      filePath: xlsxPath,
      currentFileRef: { current: xlsxPath },
      savePathRef,
      baselineStatRef,
      baselineFingerprintRef,
      dirtyReportedRef,
      sheetsRef,
      stat: async (p) => {
        statAttempt += 1
        if (statAttempt === 1) return statRealFile(p) // pre-save conflict check
        throw new Error('EIO transient stat failure') // post-save stat fails
      },
      getGrantId: () => 'grant-1',
      selectSaveFile: async () => { throw new Error('unexpected Save As') },
      confirm: () => {
        confirmCalls += 1
        return false
      },
      onSaveSuccess: () => { saveSuccessCalls += 1 },
      onDirty: () => { throw new Error('unexpected onDirty') },
      setCurrentFile: () => { throw new Error('unexpected setCurrentFile') },
    })

    assert.equal(saveSuccessCalls, 1, 'completed write must not be rejected on transient stat failure')
    assert.equal(baselineStatRef.current, null, 'stale baseline must be cleared on post-save stat error')
    assert.equal(confirmCalls, 0)

    // Subsequent save should proceed cleanly without a false conflict against the old baseline
    sheetsRef.current = makeSheet('second-save')
    await runExcelSaveFlow({
      filePath: xlsxPath,
      currentFileRef: { current: xlsxPath },
      savePathRef,
      baselineStatRef,
      baselineFingerprintRef,
      dirtyReportedRef,
      sheetsRef,
      getGrantId: () => 'grant-1',
      selectSaveFile: async () => { throw new Error('unexpected Save As') },
      confirm: () => {
        confirmCalls += 1
        return false
      },
      onSaveSuccess: () => { saveSuccessCalls += 1 },
      onDirty: () => { throw new Error('unexpected onDirty') },
      setCurrentFile: () => { throw new Error('unexpected setCurrentFile') },
    })

    assert.equal(saveSuccessCalls, 2)
    assert.equal(confirmCalls, 0, 'follow-up save after cleared baseline must not falsely conflict')
    assert.ok(baselineStatRef.current !== null, 'baseline should be repopulated on next successful stat')
  })

  await test('post-save stat with exists=false clears stale baselineStatRef', async () => {
    const csvPath = path.join(tmpDir, 'stat-missing.csv')
    fs.writeFileSync(csvPath, 'a,b\n1,2\n', 'utf8')
    const initialBaseline = statRealFile(csvPath)
    const baselineStatRef: { current: FileBaselineStat | null } = { current: initialBaseline }
    let statAttempt = 0
    let saveSuccessCalls = 0

    await runExcelSaveFlow({
      filePath: csvPath,
      currentFileRef: { current: csvPath },
      savePathRef: { current: csvPath },
      baselineStatRef,
      baselineFingerprintRef: { current: '' },
      dirtyReportedRef: { current: true },
      sheetsRef: { current: makeSheet('csv-edit') },
      stat: async (p) => {
        statAttempt += 1
        if (statAttempt === 1) return statRealFile(p)
        return { exists: false, size: 0, modifiedAt: 0, createdAt: 0, extension: 'csv' }
      },
      getGrantId: () => 'grant-csv',
      selectSaveFile: async () => { throw new Error('unexpected Save As') },
      onSaveSuccess: () => { saveSuccessCalls += 1 },
      onDirty: () => { throw new Error('unexpected onDirty') },
      setCurrentFile: () => { throw new Error('unexpected setCurrentFile') },
    })

    assert.equal(saveSuccessCalls, 1)
    assert.equal(baselineStatRef.current, null, 'baseline must be cleared when post-save stat reports exists=false')
  })

  await test('in-flight edit during Save As keeps dirtyReportedRef=true, calls onDirty, and keeps savePathRef aligned with currentFile', async () => {
    const originalPath = path.join(tmpDir, 'inflight-source.xlsx')
    const saveAsTarget = path.join(tmpDir, 'inflight-copy.xlsx')
    fs.writeFileSync(originalPath, 'original', 'utf8')
    const originalBaseline = statRealFile(originalPath)

    // External modification triggers Save As
    fs.writeFileSync(originalPath, 'original-externally-changed', 'utf8')

    const currentFileRef = { current: originalPath }
    const savePathRef = { current: originalPath }
    const baselineStatRef: { current: FileBaselineStat | null } = { current: originalBaseline }
    const baselineFingerprintRef = { current: 'initial-fp' }
    const dirtyReportedRef = { current: false }
    const sheetsRef = { current: makeSheet('before-inflight') }

    let onDirtyCalls = 0
    let onSaveSuccessCalls = 0
    const switchedTo: string[] = []

    await runExcelSaveFlow({
      filePath: originalPath,
      currentFileRef,
      savePathRef,
      baselineStatRef,
      baselineFingerprintRef,
      dirtyReportedRef,
      sheetsRef,
      getGrantId: () => 'grant-orig',
      selectSaveFile: async () => ({ path: saveAsTarget }),
      confirm: () => false, // choose Save As
      writeFile: async (target, content) => {
        fs.writeFileSync(target, content, 'utf8')
        // Simulate a user edit arriving while the write is in flight
        sheetsRef.current = makeSheet('edited-in-flight')
      },
      onSaveSuccess: () => { onSaveSuccessCalls += 1 },
      onDirty: () => { onDirtyCalls += 1 },
      setCurrentFile: (target) => { switchedTo.push(target) },
    })

    assert.equal(fs.existsSync(saveAsTarget), true)
    assert.equal(dirtyReportedRef.current, true, 'in-flight edit must keep dirtyReportedRef=true')
    assert.equal(onDirtyCalls, 1, 'in-flight edit must call onDirty')
    assert.equal(onSaveSuccessCalls, 0, 'in-flight edit must not call onSaveSuccess')
    assert.deepEqual(switchedTo, [], 'in-flight edit must not switch currentFile')
    assert.equal(savePathRef.current, originalPath, 'savePathRef must stay aligned with currentFile')
    assert.deepEqual(baselineStatRef.current, originalBaseline, 'baselineStatRef must stay aligned with filePath')
  })

  await test('cancelling selectSaveFile or switching tabs mid-save aborts cleanly without mutating savePathRef', async () => {
    const sourcePath = path.join(tmpDir, 'cancel-source.xls')
    fs.writeFileSync(sourcePath, 'xls-bytes', 'utf8')
    const initialSavePath = deriveInitialSavePath(sourcePath)
    const openStat = statRealFile(sourcePath)

    // Case 1: user cancels Save As picker
    const savePathRef1 = { current: initialSavePath }
    const baselineStatRef1: { current: FileBaselineStat | null } = { current: openStat }
    await assert.rejects(
      runExcelSaveFlow({
        filePath: sourcePath,
        currentFileRef: { current: sourcePath },
        savePathRef: savePathRef1,
        baselineStatRef: baselineStatRef1,
        baselineFingerprintRef: { current: '' },
        dirtyReportedRef: { current: true },
        sheetsRef: { current: makeSheet('cancel') },
        getGrantId: () => null,
        selectSaveFile: async () => null,
        onSaveSuccess: () => { throw new Error('unexpected onSaveSuccess') },
        onDirty: () => {},
        setCurrentFile: () => { throw new Error('unexpected setCurrentFile') },
      }),
      /cancelled/,
    )
    assert.equal(savePathRef1.current, initialSavePath)
    assert.deepEqual(baselineStatRef1.current, openStat)

    // Case 2: user switches tabs while write is in flight
    const otherTabPath = path.join(tmpDir, 'other-tab.xlsx')
    const pickedTarget = path.join(tmpDir, 'mid-switch.xlsx')
    const currentFileRef2 = { current: sourcePath }
    const savePathRef2 = { current: initialSavePath }
    const baselineStatRef2: { current: FileBaselineStat | null } = { current: openStat }
    await assert.rejects(
      runExcelSaveFlow({
        filePath: sourcePath,
        currentFileRef: currentFileRef2,
        savePathRef: savePathRef2,
        baselineStatRef: baselineStatRef2,
        baselineFingerprintRef: { current: '' },
        dirtyReportedRef: { current: true },
        sheetsRef: { current: makeSheet('switch') },
        getGrantId: () => null,
        selectSaveFile: async () => ({ path: pickedTarget }),
        writeFile: async (target, content) => {
          fs.writeFileSync(target, content, 'utf8')
          currentFileRef2.current = otherTabPath
        },
        onSaveSuccess: () => { throw new Error('unexpected onSaveSuccess') },
        onDirty: () => { throw new Error('unexpected onDirty') },
        setCurrentFile: () => { throw new Error('unexpected setCurrentFile') },
      }),
      /cancelled/,
    )
    assert.equal(savePathRef2.current, initialSavePath, 'mid-save tab switch must not mutate savePathRef')
    assert.deepEqual(baselineStatRef2.current, openStat, 'mid-save tab switch must not mutate baselineStatRef')
  })

  await test('source contract: ExcelEditor uses transferable buffer read, worker import/export, and AbortController cancellation', () => {
    assert.match(
      excelSrc,
      /readSpreadsheetTransferableBuffer\(filePath,\s*\{\s*knownSizeBytes\s*\}/,
      'ExcelEditor load must use readSpreadsheetTransferableBuffer with knownSizeBytes',
    )
    assert.match(
      excelSrc,
      /importXlsxWorkbook\(buffer,\s*\{[\s\S]*?signal:\s*abortController\.signal/,
      'ExcelEditor load must pass abortController.signal to importXlsxWorkbook',
    )
    assert.match(
      excelSrc,
      /abortController\.abort\(\)[\s\S]*?activeSaveAbortRef\.current\?\.abort\(\)/,
      'ExcelEditor load cleanup must abort both in-flight load and in-flight save workers',
    )
    assert.match(
      excelSrc,
      /exportSheetsToXlsxBuffer\(\s*snapshot,[\s\S]*?signal:\s*saveAbortController\.signal/,
      'ExcelEditor save must pass saveAbortController.signal to exportSheetsToXlsxBuffer',
    )
  })

  await test('aborting worker export mid-serialization terminates worker, blocks disk write, and keeps saveChain reusable', async () => {
    interface SaveMockWorker {
      worker: XlsxWorkerLike
      terminated: boolean
      requests: XlsxWorkerRequest[]
      emitResponse: (response: XlsxWorkerResponse) => void
    }
    const spawned: SaveMockWorker[] = []
    const client = new XlsxWorkerClient({
      createWorker: () => {
        const messageListeners = new Set<(event: MessageEvent<unknown>) => void>()
        const record: SaveMockWorker = {
          terminated: false,
          requests: [],
          emitResponse(response) {
            for (const listener of [...messageListeners]) {
              listener({ data: response } as MessageEvent<unknown>)
            }
          },
          worker: {
            postMessage(message: unknown) {
              record.requests.push(message as XlsxWorkerRequest)
            },
            terminate() {
              record.terminated = true
            },
            addEventListener(type: string, listener: unknown) {
              if (type === 'message') {
                messageListeners.add(listener as (event: MessageEvent<unknown>) => void)
              }
            },
            removeEventListener(type: string, listener: unknown) {
              if (type === 'message') {
                messageListeners.delete(listener as (event: MessageEvent<unknown>) => void)
              }
            },
          },
        }
        spawned.push(record)
        return record.worker
      },
      idleTtlMs: 60_000,
      defaultTimeoutMs: 5_000,
    })

    const targetPath = path.join(tmpDir, 'aborted-save.xlsx')
    let writeCalls = 0
    let saveChain = Promise.resolve()

    const enqueueSave = (signal: AbortSignal, sheets: FakeSheet[]): Promise<void> => {
      const save = saveChain.then(async () => {
        const buffer = await client.exportXlsx(sheets as unknown as never[], { signal })
        if (signal.aborted) {
          throw new Error('cancelled')
        }
        writeCalls += 1
        fs.writeFileSync(targetPath, Buffer.from(buffer))
      })
      saveChain = save.catch(() => undefined)
      return save
    }

    // First save aborted mid-serialization (e.g. tab switch or conflict reload).
    const abort1 = new AbortController()
    const save1 = enqueueSave(abort1.signal, makeSheet('stale-snapshot'))
    await Promise.resolve()
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].requests.length, 1)

    abort1.abort()
    await assert.rejects(
      save1,
      (err: unknown) => isXlsxWorkerCancelledError(err),
    )
    assert.equal(spawned[0].terminated, true, 'aborting export must terminate the worker immediately')
    assert.equal(writeCalls, 0, 'aborted export must never reach saveFileBuffer / disk write')
    assert.equal(fs.existsSync(targetPath), false, 'target file must not be created on cancelled save')

    // Subsequent save on reset saveChain must spawn a clean worker and succeed.
    const abort2 = new AbortController()
    const save2 = enqueueSave(abort2.signal, makeSheet('fresh-snapshot'))
    await Promise.resolve()
    assert.equal(spawned.length, 2, 'follow-up save must spawn a fresh worker')
    const exportedBytes = new TextEncoder().encode('PK-fresh-xlsx').buffer
    spawned[1].emitResponse({
      requestId: spawned[1].requests[0].requestId,
      ok: true,
      type: 'exportXlsx',
      result: exportedBytes,
    })
    await save2
    assert.equal(writeCalls, 1)
    assert.equal(fs.readFileSync(targetPath, 'utf8'), 'PK-fresh-xlsx')
    client.dispose()
  })
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
