import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import type { Sheet } from '@fortune-sheet/core'
import type { WorkbookInstance } from '@fortune-sheet/react'
import { documentBridge } from '../../src/lightweight-office/agent/document-bridge'
import { excelSheetsShareContentReferences } from '../../src/lightweight-office/utils/excel-dirty'

// Stub CSS imports so Node 22 + tsx-web-register can import ExcelEditor.tsx directly.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) {
      return { format: 'module', source: '', shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

type ExcelEditorModule = typeof import('../../src/lightweight-office/editors/ExcelEditor')

let excelEditorMod: ExcelEditorModule

function createMockWorkbook(initialA1 = 'initial') {
  const sheets: Sheet[] = [
    {
      id: 'sheet-1',
      name: 'Sheet1',
      status: 1,
      order: 0,
      row: 10,
      column: 10,
      data: [
        [{ v: initialA1, m: initialA1 }, null],
        [null, null],
      ],
    },
  ]

  const api = {
    getAllSheets: () => sheets,
    getSheet: () => sheets[0],
    setCellValue: (row: number, col: number, value: unknown) => {
      const sheet = sheets[0]
      if (!sheet.data) sheet.data = []
      while (sheet.data.length <= row) sheet.data.push([])
      const nextData = sheet.data.map((r, rIdx) => {
        if (rIdx !== row) return r
        const nextRow = [...r]
        nextRow[col] = { v: value as string, m: String(value ?? '') }
        return nextRow
      })
      sheet.data = nextData
    },
    getCellValue: (row: number, col: number, opts?: { type?: string }) => {
      const cell = sheets[0].data?.[row]?.[col]
      if (!cell) return null
      if (opts?.type === 'f') return null
      return opts?.type === 'm' ? cell.m : cell.v
    },
    activateSheet: () => undefined,
    setSelection: () => undefined,
    scroll: () => undefined,
  } as unknown as WorkbookInstance

  return {
    api,
    sheets,
    snapshotSheets: (): Sheet[] => sheets.map((s) => ({ ...s })),
    getA1: () => sheets[0].data?.[0]?.[0]?.v,
  }
}

async function testLanguageRemountKeepsRevisionAtZeroWithoutFalseConflict(): Promise<void> {
  const {
    attachWorkbookForKey,
    buildExcelWorkbookKey,
    completeWorkbookSettle,
    createExcelGuardState,
    evaluateExcelChangeForBridge,
    resetGuardForWorkbookKeyChange,
  } = excelEditorMod
  const filePath = '/tmp/excel-remount-6a.xlsx'
  const mock = createMockWorkbook('orig')
  documentBridge.clear()
  documentBridge.setExcel(mock.api, filePath)
  documentBridge.beginRun('run-6a', filePath)

  const guard = createExcelGuardState()
  const enKey = buildExcelWorkbookKey(filePath, 0, 'en')
  assert.equal(attachWorkbookForKey(guard, enKey), true)
  completeWorkbookSettle(guard)
  assert.equal(guard.suppressDirty, false)
  assert.equal(documentBridge.getState().revision, 0)

  // Simulate UI language switch (en -> zh): Workbook key changes and remounts.
  const zhKey = buildExcelWorkbookKey(filePath, 0, 'zh')
  resetGuardForWorkbookKeyChange(guard)
  assert.equal(guard.ready, false)
  assert.equal(guard.suppressDirty, true)
  assert.equal(guard.watchInitialEdits, true)

  // Remount attaches new Workbook instance for zhKey -> starts fresh settle timer.
  documentBridge.setExcel(mock.api, filePath)
  assert.equal(attachWorkbookForKey(guard, zhKey), true)
  assert.equal(guard.suppressDirty, true)

  // FortuneSheet hydration emits onChange with freshly materialized sheet data.
  const hydratedDecision = evaluateExcelChangeForBridge(guard, {
    contentReferencesUnchanged: false,
    isAgentMutating: documentBridge.isAgentMutating(),
  })
  assert.deepEqual(hydratedDecision, {
    markUserEditCount: 0,
    consumedPendingEcho: false,
    suppressed: true,
  })
  for (let i = 0; i < hydratedDecision.markUserEditCount; i += 1) {
    documentBridge.markUserEdit()
  }
  assert.equal(documentBridge.getState().revision, 0)

  // Agent write with baseRevision: 0 succeeds with no false revision conflict.
  const result = await documentBridge.execute({
    action: 'setCellValue',
    ref: 'A1',
    value: 'agent-after-remount',
    runId: 'run-6a',
    operationId: 'op-6a',
    baseRevision: 0,
  }) as { success: boolean; revision?: number; error?: string }
  assert.equal(result.success, true, `unexpected conflict: ${result.error}`)
  assert.equal(result.revision, 1)
  assert.equal(mock.getA1(), 'agent-after-remount')

  // Verify dirtyReported is preserved across a language switch.
  guard.dirtyReported = true
  resetGuardForWorkbookKeyChange(guard)
  assert.equal(guard.dirtyReported, true)
  assert.equal(attachWorkbookForKey(guard, buildExcelWorkbookKey(filePath, 0, 'es')), true)
  assert.equal(guard.dirtyReported, true)

  documentBridge.endRun('run-6a')
  documentBridge.clear()
}

async function testAgentWriteDuringSettleEchoThenUserEditDetectsConflict(): Promise<void> {
  const {
    attachWorkbookForKey,
    buildExcelWorkbookKey,
    createExcelGuardState,
    evaluateExcelChangeForBridge,
    evaluateInitialOperationsForBridge,
    recordExcelAgentMutationDuringSettle,
  } = excelEditorMod
  const filePath = '/tmp/excel-settle-echo-6b-order1.xlsx'
  const mock = createMockWorkbook('initial')
  documentBridge.clear()
  documentBridge.setExcel(mock.api, filePath)
  documentBridge.beginRun('run-6b-1', filePath)

  const guard = createExcelGuardState()
  const key = buildExcelWorkbookKey(filePath, 0, 'en')
  assert.equal(attachWorkbookForKey(guard, key), true)
  assert.equal(guard.suppressDirty, true)

  const unsubscribe = documentBridge.subscribeDocumentEvents((event) => {
    recordExcelAgentMutationDuringSettle(guard, event)
  })

  try {
    const beforeSnapshot = mock.snapshotSheets()

    // 1. Agent writes A1 during the 500ms settle window.
    const write1 = await documentBridge.execute({
      action: 'setCellValue',
      ref: 'A1',
      value: 'agent-v1',
      runId: 'run-6b-1',
      operationId: 'op-6b-1a',
      baseRevision: 0,
    }) as { success: boolean; revision?: number }
    assert.equal(write1.success, true)
    assert.equal(write1.revision, 1)
    assert.equal(guard.pendingAgentEcho, true)

    // 2. Selection-only onChange during settle must NOT consume pendingAgentEcho.
    const selectionDecision = evaluateExcelChangeForBridge(guard, {
      contentReferencesUnchanged: true,
      isAgentMutating: documentBridge.isAgentMutating(),
    })
    assert.deepEqual(selectionDecision, {
      markUserEditCount: 0,
      consumedPendingEcho: false,
      suppressed: true,
    })
    assert.equal(guard.pendingAgentEcho, true)

    // 3. FortuneSheet async echo onChange arrives with changed data reference.
    const afterAgentSnapshot = mock.snapshotSheets()
    assert.equal(excelSheetsShareContentReferences(beforeSnapshot, afterAgentSnapshot), false)
    const echoDecision = evaluateExcelChangeForBridge(guard, {
      contentReferencesUnchanged: false,
      isAgentMutating: documentBridge.isAgentMutating(),
    })
    assert.deepEqual(echoDecision, {
      markUserEditCount: 1,
      consumedPendingEcho: true,
      suppressed: true,
    })
    assert.equal(guard.pendingAgentEcho, false)
    for (let i = 0; i < echoDecision.markUserEditCount; i += 1) {
      documentBridge.markUserEdit()
    }
    // Echo was absorbed by documentBridge; revision remains 1.
    assert.equal(documentBridge.getState().revision, 1)

    // 4. Genuine user edit arrives within 150ms via handleInitialOperations.
    mock.api.setCellValue(0, 0, 'user-edit')
    const userOpDecision = evaluateInitialOperationsForBridge(guard, {
      isAgentMutating: documentBridge.isAgentMutating(),
    })
    assert.deepEqual(userOpDecision, {
      markUserEditCount: 1,
      consumedPendingEcho: false,
    })
    for (let i = 0; i < userOpDecision.markUserEditCount; i += 1) {
      documentBridge.markUserEdit()
    }
    assert.equal(documentBridge.getState().revision, 2)

    // 5. Next agent write on run-6b-1 must detect revision conflict and preserve user edit.
    const write2 = await documentBridge.execute({
      action: 'setCellValue',
      ref: 'A1',
      value: 'agent-v2-overwrites-user',
      runId: 'run-6b-1',
      operationId: 'op-6b-1b',
    }) as { success: boolean; revision?: number; error?: string }
    assert.equal(write2.success, false)
    assert.match(write2.error ?? '', /Document revision conflict: expected 1, current 2/)
    assert.equal(mock.getA1(), 'user-edit')
  } finally {
    unsubscribe()
    documentBridge.endRun('run-6b-1')
    documentBridge.clear()
  }
}

async function testUserEditBeforeEchoDuringSettleStillBumpsRevisionToTwo(): Promise<void> {
  const {
    attachWorkbookForKey,
    buildExcelWorkbookKey,
    createExcelGuardState,
    evaluateExcelChangeForBridge,
    evaluateInitialOperationsForBridge,
    recordExcelAgentMutationDuringSettle,
  } = excelEditorMod
  const filePath = '/tmp/excel-settle-echo-6b-order2.xlsx'
  const mock = createMockWorkbook('initial')
  documentBridge.clear()
  documentBridge.setExcel(mock.api, filePath)
  documentBridge.beginRun('run-6b-2', filePath)

  const guard = createExcelGuardState()
  assert.equal(attachWorkbookForKey(guard, buildExcelWorkbookKey(filePath, 0, 'en')), true)

  const unsubscribe = documentBridge.subscribeDocumentEvents((event) => {
    recordExcelAgentMutationDuringSettle(guard, event)
  })

  try {
    // 1. Agent writes A1 during settle.
    const write1 = await documentBridge.execute({
      action: 'setCellValue',
      ref: 'A1',
      value: 'agent-v1',
      runId: 'run-6b-2',
      operationId: 'op-6b-2a',
      baseRevision: 0,
    }) as { success: boolean; revision?: number }
    assert.equal(write1.success, true)
    assert.equal(write1.revision, 1)
    assert.equal(guard.pendingAgentEcho, true)

    // 2. Genuine user edit arrives via handleInitialOperations BEFORE async echo onChange.
    mock.api.setCellValue(0, 0, 'user-fast-edit')
    const userOpDecision = evaluateInitialOperationsForBridge(guard, {
      isAgentMutating: documentBridge.isAgentMutating(),
    })
    assert.deepEqual(userOpDecision, {
      markUserEditCount: 1,
      consumedPendingEcho: true,
    })
    assert.equal(guard.pendingAgentEcho, false)
    for (let i = 0; i < userOpDecision.markUserEditCount; i += 1) {
      documentBridge.markUserEdit()
    }
    // Single markUserEdit clears lastAgentWorkbookFingerprint and bumps revision to 2.
    assert.equal(documentBridge.getState().revision, 2)

    // 3. Delayed async echo onChange arrives during settle -> must NOT bump revision again.
    const lateEchoDecision = evaluateExcelChangeForBridge(guard, {
      contentReferencesUnchanged: false,
      isAgentMutating: documentBridge.isAgentMutating(),
    })
    assert.deepEqual(lateEchoDecision, {
      markUserEditCount: 0,
      consumedPendingEcho: false,
      suppressed: true,
    })
    assert.equal(documentBridge.getState().revision, 2)

    // 4. Next agent write must detect revision conflict.
    const write2 = await documentBridge.execute({
      action: 'setCellValue',
      ref: 'A1',
      value: 'agent-v2-overwrites-user',
      runId: 'run-6b-2',
      operationId: 'op-6b-2b',
    }) as { success: boolean; error?: string }
    assert.equal(write2.success, false)
    assert.match(write2.error ?? '', /Document revision conflict: expected 1, current 2/)
    assert.equal(mock.getA1(), 'user-fast-edit')
  } finally {
    unsubscribe()
    documentBridge.endRun('run-6b-2')
    documentBridge.clear()
  }
}

async function testSameWorkbookKeyHandleRefreshDoesNotRearmSettleAndReadDoesNotArmEcho(): Promise<void> {
  const {
    EXCEL_AGENT_ECHO_TIMEOUT_MS,
    EXCEL_SETTLE_WINDOW_MS,
    attachWorkbookForKey,
    buildExcelWorkbookKey,
    completeWorkbookSettle,
    createExcelGuardState,
    evaluateExcelChangeForBridge,
    evaluateInitialOperationsForBridge,
    recordExcelAgentMutationDuringSettle,
  } = excelEditorMod
  const filePath = '/tmp/excel-same-key-refresh.xlsx'
  const mock = createMockWorkbook('initial')
  documentBridge.clear()
  documentBridge.setExcel(mock.api, filePath)
  documentBridge.beginRun('run-refresh', filePath)

  const guard = createExcelGuardState()
  const key = buildExcelWorkbookKey(filePath, 0, 'en')
  assert.equal(attachWorkbookForKey(guard, key), true)

  const unsubscribe = documentBridge.subscribeDocumentEvents((event) => {
    recordExcelAgentMutationDuringSettle(guard, event)
  })

  try {
    // readDocument during settle must NOT arm pendingAgentEcho.
    const readRes = await documentBridge.execute({
      action: 'readDocument',
      runId: 'run-refresh',
      operationId: 'op-read',
    }) as { success: boolean }
    assert.equal(readRes.success, true)
    assert.equal(guard.pendingAgentEcho, false)

    // Complete settle window.
    completeWorkbookSettle(guard)
    assert.equal(guard.suppressDirty, false)
    assert.equal(guard.watchInitialEdits, false)
    assert.equal(guard.pendingAgentEcho, false)

    // Normal Fortune imperative handle refresh for the same workbookKey must NOT re-arm settle.
    assert.equal(attachWorkbookForKey(guard, key), false)
    assert.equal(guard.suppressDirty, false)
    assert.equal(guard.watchInitialEdits, false)

    // Post-settle user content change still reports a user edit.
    const postSettleChange = evaluateExcelChangeForBridge(guard, {
      contentReferencesUnchanged: false,
      isAgentMutating: false,
    })
    assert.deepEqual(postSettleChange, {
      markUserEditCount: 1,
      consumedPendingEcho: false,
      suppressed: false,
    })

    // While isAgentMutating is true, handleInitialOperations must not mark user edit or consume echo.
    guard.suppressDirty = true
    guard.pendingAgentEcho = true
    const duringAgentOp = evaluateInitialOperationsForBridge(guard, { isAgentMutating: true })
    assert.deepEqual(duringAgentOp, { markUserEditCount: 0, consumedPendingEcho: false })
    assert.equal(guard.pendingAgentEcho, true)

    // Settle completion clears any pendingAgentEcho flag.
    completeWorkbookSettle(guard)
    assert.equal(guard.pendingAgentEcho, false)

    // Verify exported timing constants match design contract.
    assert.equal(EXCEL_SETTLE_WINDOW_MS, 500)
    assert.equal(EXCEL_AGENT_ECHO_TIMEOUT_MS, 150)
  } finally {
    unsubscribe()
    documentBridge.endRun('run-refresh')
    documentBridge.clear()
  }
}

async function main(): Promise<void> {
  excelEditorMod = await import('../../src/lightweight-office/editors/ExcelEditor')
  await testLanguageRemountKeepsRevisionAtZeroWithoutFalseConflict()
  await testAgentWriteDuringSettleEchoThenUserEditDetectsConflict()
  await testUserEditBeforeEchoDuringSettleStillBumpsRevisionToTwo()
  await testSameWorkbookKeyHandleRefreshDoesNotRearmSettleAndReadDoesNotArmEcho()
  console.log('excel-remount-false-conflict-and-settle-echo-drop: all assertions passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
