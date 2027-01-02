import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  applySaveAsTabTransition,
  canSaveAsToPath,
  registerOpenTabsProvider,
  selectGuardedSaveAsPath,
  type SaveAsMergeTabItem,
} from '../src/lightweight-office/utils/save-as-guard'
import { registerDocumentDirtyProbe, useEditorStore } from '../src/stores/editor.store'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function withPlatform<T>(platform: string, fn: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    value: { platform },
    configurable: true,
  })
  return fn().finally(() => {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous)
    else delete (globalThis as Record<string, unknown>).navigator
  })
}

async function run(): Promise<void> {
  // 1. Tab A Save As -> open dirty tab B is blocked before any disk write; B stays dirty with draftRevisions intact.
  await withPlatform('Linux x86_64', async () => {
    const tabA: SaveAsMergeTabItem = {
      id: 'tab-a',
      path: '/tmp/wae-save-as/a.txt',
      name: 'a.txt',
      kind: 'text',
      dirty: true,
    }
    const tabB: SaveAsMergeTabItem = {
      id: 'tab-b',
      path: '/tmp/wae-save-as/b.txt',
      name: 'b.txt',
      kind: 'text',
      dirty: true,
    }
    const tabs: SaveAsMergeTabItem[] = [tabA, tabB]
    const draftRevisions = new Map<string, number>([
      [tabA.id, 2],
      [tabB.id, 5],
    ])
    const unregister = registerOpenTabsProvider(() => tabs)
    useEditorStore.getState().setCurrentFile(tabA.path)
    try {
      const check = canSaveAsToPath('/tmp/wae-save-as//b.txt', tabA.path)
      assert.deepEqual(check, {
        allowed: false,
        reason: 'dirty-open-tab',
        errorKey: 'appShell.saveAsDirtyTabBlocked',
        tabId: 'tab-b',
        tabPath: '/tmp/wae-save-as/b.txt',
      })

      const notifications: string[] = []
      let writeCalls = 0
      const target = await selectGuardedSaveAsPath('a.txt', tabA.path, {
        selectSaveFile: async () => ({ path: '/tmp/wae-save-as//b.txt' }),
        notify: (message) => notifications.push(message),
      })

      assert.equal(target, null, 'blocked dirty target must return null before write')
      if (target) {
        writeCalls += 1
      }
      assert.equal(writeCalls, 0, 'disk write API must never be called when target tab is dirty')
      assert.equal(notifications.length, 1, 'user must be notified with a localized message')
      assert.ok(notifications[0] && notifications[0].length > 0)
      assert.equal(tabB.dirty, true, 'target tab B must remain dirty')
      assert.equal(draftRevisions.get(tabB.id), 5, 'target tab B draftRevisions must remain intact')
    } finally {
      unregister()
      useEditorStore.getState().setCurrentFile(null)
    }
  })

  // 2. Windows mixed-slash and case-insensitive path variants also block dirty target tab B.
  await withPlatform('Win32', async () => {
    const tabs: SaveAsMergeTabItem[] = [
      { id: 'tab-a', path: 'C:\\Work\\DocA.docx', name: 'DocA.docx', kind: 'word', dirty: true },
      { id: 'tab-b', path: 'C:\\Work\\DocB.docx', name: 'DocB.docx', kind: 'word', dirty: true },
    ]
    const unregister = registerOpenTabsProvider(() => tabs)
    try {
      const check = canSaveAsToPath('c:/work/docb.docx', 'C:\\Work\\DocA.docx')
      assert.equal(check.allowed, false)
      assert.equal(!check.allowed && check.reason === 'dirty-open-tab' ? check.tabId : null, 'tab-b')

      // Saving tab A onto itself (different slash/case variant) is allowed.
      const selfCheck = canSaveAsToPath('c:/work/doca.docx', 'C:\\Work\\DocA.docx')
      assert.deepEqual(selfCheck, { allowed: true })
    } finally {
      unregister()
    }
  })

  // 3. Unreported draft probe on target tab B also blocks Save As even if tab.dirty is still false.
  await withPlatform('Linux x86_64', async () => {
    const tabs: SaveAsMergeTabItem[] = [
      { id: 'tab-a', path: '/tmp/wae-save-as/a.xlsx', name: 'a.xlsx', kind: 'excel', dirty: true },
      { id: 'tab-b', path: '/tmp/wae-save-as/b.xlsx', name: 'b.xlsx', kind: 'excel', dirty: false },
    ]
    const unregisterTabs = registerOpenTabsProvider(() => tabs)
    const unregisterProbe = registerDocumentDirtyProbe('/tmp/wae-save-as/b.xlsx', () => true)
    try {
      const check = canSaveAsToPath('/tmp/wae-save-as/b.xlsx', '/tmp/wae-save-as/a.xlsx')
      assert.equal(check.allowed, false)
    } finally {
      unregisterProbe()
      unregisterTabs()
    }
  })

  // 4. Tab A Save As -> open clean tab B is allowed; merge closes A, activates B, clears draftRevisions for both A and B, and signals editor reset.
  await withPlatform('Linux x86_64', async () => {
    const tabs: SaveAsMergeTabItem[] = [
      { id: 'tab-a', path: '/tmp/wae-save-as/a.txt', name: 'a.txt', kind: 'text', dirty: true },
      { id: 'tab-b', path: '/tmp/wae-save-as/b.txt', name: 'b.txt', kind: 'text', dirty: false },
    ]
    const draftRevisions = new Map<string, number>([
      ['tab-a', 2],
      ['tab-b', 5],
    ])
    const guardDiscarded = new Map<string, number>([
      ['tab-a', 2],
      ['tab-b', 5],
    ])
    const unregister = registerOpenTabsProvider(() => tabs)
    try {
      const notifications: string[] = []
      const target = await selectGuardedSaveAsPath('a.txt', '/tmp/wae-save-as/a.txt', {
        selectSaveFile: async () => ({ path: '/tmp/wae-save-as/b.txt' }),
        notify: (message) => notifications.push(message),
      })
      assert.equal(target, '/tmp/wae-save-as/b.txt')
      assert.deepEqual(notifications, [])

      const transition = applySaveAsTabTransition({
        tabs,
        currentFile: '/tmp/wae-save-as/a.txt',
        savedPath: '/tmp/wae-save-as/b.txt',
        draftRevisions,
        guardDiscarded,
      })
      assert.equal(transition.mergedTargetTabId, 'tab-b')
      assert.equal(transition.shouldResetEditor, true)
      assert.equal(transition.tabs.length, 1)
      assert.equal(transition.tabs[0]?.id, 'tab-b')
      assert.equal(transition.tabs[0]?.dirty, false)
      assert.equal(draftRevisions.has('tab-a'), false, 'source tab draftRevisions must be removed')
      assert.equal(draftRevisions.has('tab-b'), false, 'target tab draftRevisions must be cleared on merge')
      assert.equal(guardDiscarded.has('tab-a'), false)
      assert.equal(guardDiscarded.has('tab-b'), false)
    } finally {
      unregister()
    }
  })

  // 5. Tab A Save As -> new/closed path C updates tab A in-place without triggering merge reset.
  await withPlatform('Linux x86_64', async () => {
    const tabs: SaveAsMergeTabItem[] = [
      { id: 'tab-a', path: '/tmp/wae-save-as/a.txt', name: 'a.txt', kind: 'text', dirty: true },
    ]
    const draftRevisions = new Map<string, number>([['tab-a', 3]])
    const transition = applySaveAsTabTransition({
      tabs,
      currentFile: '/tmp/wae-save-as/a.txt',
      savedPath: '/tmp/wae-save-as/c.md',
      draftRevisions,
    })
    assert.equal(transition.mergedTargetTabId, null)
    assert.equal(transition.shouldResetEditor, false)
    assert.equal(transition.tabs.length, 1)
    assert.equal(transition.tabs[0]?.path, '/tmp/wae-save-as/c.md')
    assert.equal(transition.tabs[0]?.name, 'c.md')
    assert.equal(transition.tabs[0]?.dirty, false)
  })

  // 5b. Extension guard blocks legacy formats (.doc/.odt/.xls/.ods/.ppt/.odp) for both same-path and different-path targets,
  // while allowing modern formats (.docx/.xlsx/.csv/.pptx) and forwarding strictFilters to selectSaveFile.
  await withPlatform('Linux x86_64', async () => {
    const legacyCases: Array<{
      sourcePath: string
      otherLegacyPath: string
      defaultName: string
      allowedExtensions: readonly string[]
      validTargets: readonly string[]
    }> = [
      {
        sourcePath: '/tmp/wae-save-as/report.doc',
        otherLegacyPath: '/tmp/wae-save-as/copy.DOC',
        defaultName: 'report.docx',
        allowedExtensions: ['.DOCX'],
        validTargets: ['/tmp/wae-save-as/report.docx', '/tmp/wae-save-as/REPORT.DOCX'],
      },
      {
        sourcePath: '/tmp/wae-save-as/report.odt',
        otherLegacyPath: '/tmp/wae-save-as/copy.odt',
        defaultName: 'report.docx',
        allowedExtensions: ['docx'],
        validTargets: ['/tmp/wae-save-as/report.docx'],
      },
      {
        sourcePath: '/tmp/wae-save-as/budget.xls',
        otherLegacyPath: '/tmp/wae-save-as/copy.xls',
        defaultName: 'budget.xlsx',
        allowedExtensions: ['xlsx', 'csv'],
        validTargets: ['/tmp/wae-save-as/budget.xlsx', '/tmp/wae-save-as/budget.csv'],
      },
      {
        sourcePath: '/tmp/wae-save-as/budget.ods',
        otherLegacyPath: '/tmp/wae-save-as/copy.ods',
        defaultName: 'budget.xlsx',
        allowedExtensions: ['xlsx', 'csv'],
        validTargets: ['/tmp/wae-save-as/budget.xlsx', '/tmp/wae-save-as/budget.csv'],
      },
      {
        sourcePath: '/tmp/wae-save-as/deck.ppt',
        otherLegacyPath: '/tmp/wae-save-as/copy.ppt',
        defaultName: 'deck.pptx',
        allowedExtensions: ['pptx'],
        validTargets: ['/tmp/wae-save-as/deck.pptx'],
      },
      {
        sourcePath: '/tmp/wae-save-as/deck.odp',
        otherLegacyPath: '/tmp/wae-save-as/copy.odp',
        defaultName: 'deck.pptx',
        allowedExtensions: ['pptx'],
        validTargets: ['/tmp/wae-save-as/deck.pptx'],
      },
    ]

    for (const item of legacyCases) {
      for (const blockedTarget of [item.sourcePath, item.otherLegacyPath]) {
        const check = canSaveAsToPath(blockedTarget, item.sourcePath, {
          allowedExtensions: item.allowedExtensions,
        })
        assert.equal(check.allowed, false, `${blockedTarget} must be blocked`)
        assert.equal(check.reason, 'unsupported-extension')
        assert.equal(check.errorKey, 'appShell.saveAsUnsupportedExtension')

        const notifications: string[] = []
        const strictFlags: Array<boolean | undefined> = []
        let writeCalls = 0
        const target = await selectGuardedSaveAsPath(item.defaultName, item.sourcePath, {
          allowedExtensions: item.allowedExtensions,
          selectSaveFile: async (_name, _filters, strictFilters) => {
            strictFlags.push(strictFilters)
            return { path: blockedTarget }
          },
          notify: (message) => notifications.push(message),
        })
        assert.equal(target, null, `selectGuardedSaveAsPath must reject ${blockedTarget}`)
        if (target) writeCalls += 1
        assert.equal(writeCalls, 0, 'disk write callback must never be called for unsupported extension')
        assert.equal(notifications.length, 1, 'localized notification must be emitted')
        assert.ok(notifications[0] && notifications[0].length > 0)
        assert.deepEqual(strictFlags, [true], 'strictFilters must default to true when allowedExtensions is set')
      }

      for (const validTarget of item.validTargets) {
        const check = canSaveAsToPath(validTarget, item.sourcePath, {
          allowedExtensions: item.allowedExtensions,
        })
        assert.deepEqual(check, { allowed: true })

        const notifications: string[] = []
        const target = await selectGuardedSaveAsPath(item.defaultName, item.sourcePath, {
          allowedExtensions: item.allowedExtensions,
          selectSaveFile: async () => ({ path: validTarget }),
          notify: (message) => notifications.push(message),
        })
        assert.equal(target, validTarget)
        assert.deepEqual(notifications, [])
      }
    }

    // Excel conflict Save As after serialization: XLSX buffer cannot be saved to .csv and CSV buffer cannot be saved to .xlsx.
    const xlsxOnlyRejectCsv = canSaveAsToPath('/tmp/wae-save-as/out.csv', '/tmp/wae-save-as/budget.xlsx', {
      allowedExtensions: ['xlsx'],
    })
    assert.equal(xlsxOnlyRejectCsv.allowed, false)
    assert.equal(xlsxOnlyRejectCsv.reason, 'unsupported-extension')

    const csvOnlyRejectXlsx = canSaveAsToPath('/tmp/wae-save-as/out.xlsx', '/tmp/wae-save-as/budget.csv', {
      allowedExtensions: ['csv'],
    })
    assert.equal(csvOnlyRejectXlsx.allowed, false)
    assert.equal(csvOnlyRejectXlsx.reason, 'unsupported-extension')
  })

  // 6. Structural verification: all 6 editors route Save As through selectGuardedSaveAsPath with no unguarded selectSaveFile calls.
  const editorFiles = [
    'src/lightweight-office/editors/WordEditor.tsx',
    'src/lightweight-office/editors/ExcelEditor.tsx',
    'src/lightweight-office/editors/use-pdf-save.ts',
    'src/lightweight-office/editors/use-presentation-file-actions.ts',
    'src/lightweight-office/editors/CodeEditor.tsx',
    'src/lightweight-office/editors/TextEditor.tsx',
  ]
  for (const relPath of editorFiles) {
    const content = fs.readFileSync(path.join(root, relPath), 'utf8')
    assert.match(
      content,
      /\bselectGuardedSaveAsPath\s*\(/,
      `${relPath} must use selectGuardedSaveAsPath for Save As target selection`,
    )
    assert.doesNotMatch(
      content,
      /\bdesktopApi\.files\.selectSaveFile\s*\(/,
      `${relPath} must not bypass selectGuardedSaveAsPath with raw desktopApi.files.selectSaveFile`,
    )
  }

  const shellContent = fs.readFileSync(
    path.join(root, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
    'utf8',
  )
  assert.match(shellContent, /\bregisterOpenTabsProvider\s*\(/)
  assert.match(shellContent, /\bapplySaveAsTabTransition\s*\(/)

  console.log('save-as-open-tab-guard tests passed')
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
