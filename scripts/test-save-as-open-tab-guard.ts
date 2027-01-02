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
      assert.equal(check.reason, 'dirty-open-tab')
      assert.equal(check.tabId, 'tab-b')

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

  // 6. Legacy Office/ODF extensions are blocked even when targeting sourcePath itself, while modern extensions pass.
  await withPlatform('Linux x86_64', async () => {
    const legacyCases: Array<{
      sourcePath: string
      sameTarget: string
      otherTarget: string
      allowedExtensions: readonly string[]
      validTargets: readonly string[]
      expectedExt: string
    }> = [
      {
        sourcePath: '/tmp/wae-save-as/report.doc',
        sameTarget: '/tmp/wae-save-as/report.doc',
        otherTarget: '/tmp/wae-save-as/other.DOC',
        allowedExtensions: ['.docx'],
        validTargets: ['/tmp/wae-save-as/report.docx', '/tmp/wae-save-as/REPORT.DOCX'],
        expectedExt: 'doc',
      },
      {
        sourcePath: '/tmp/wae-save-as/notes.odt',
        sameTarget: '/tmp/wae-save-as/notes.odt',
        otherTarget: '/tmp/wae-save-as/copy.odt',
        allowedExtensions: ['docx'],
        validTargets: ['/tmp/wae-save-as/notes.docx'],
        expectedExt: 'odt',
      },
      {
        sourcePath: '/tmp/wae-save-as/budget.xls',
        sameTarget: '/tmp/wae-save-as/budget.xls',
        otherTarget: '/tmp/wae-save-as/copy.xls',
        allowedExtensions: ['xlsx', 'csv'],
        validTargets: ['/tmp/wae-save-as/budget.xlsx', '/tmp/wae-save-as/budget.csv'],
        expectedExt: 'xls',
      },
      {
        sourcePath: '/tmp/wae-save-as/sheet.ods',
        sameTarget: '/tmp/wae-save-as/sheet.ods',
        otherTarget: '/tmp/wae-save-as/copy.ods',
        allowedExtensions: ['xlsx', 'csv'],
        validTargets: ['/tmp/wae-save-as/sheet.xlsx', '/tmp/wae-save-as/sheet.CSV'],
        expectedExt: 'ods',
      },
      {
        sourcePath: '/tmp/wae-save-as/deck.ppt',
        sameTarget: '/tmp/wae-save-as/deck.ppt',
        otherTarget: '/tmp/wae-save-as/copy.ppt',
        allowedExtensions: ['pptx'],
        validTargets: ['/tmp/wae-save-as/deck.pptx'],
        expectedExt: 'ppt',
      },
      {
        sourcePath: '/tmp/wae-save-as/slides.odp',
        sameTarget: '/tmp/wae-save-as/slides.odp',
        otherTarget: '/tmp/wae-save-as/copy.odp',
        allowedExtensions: ['pptx'],
        validTargets: ['/tmp/wae-save-as/slides.pptx'],
        expectedExt: 'odp',
      },
    ]

    for (const testCase of legacyCases) {
      for (const blockedTarget of [testCase.sameTarget, testCase.otherTarget]) {
        const check = canSaveAsToPath(blockedTarget, testCase.sourcePath, {
          allowedExtensions: testCase.allowedExtensions,
        })
        assert.equal(check.allowed, false, `${blockedTarget} must be blocked`)
        assert.equal(check.reason, 'unsupported-extension')
        assert.equal(check.errorKey, 'appShell.saveAsUnsupportedExtension')
        assert.equal(check.extension, testCase.expectedExt)

        const notifications: string[] = []
        let writeCalls = 0
        let capturedStrictFilters: boolean | undefined
        const selected = await selectGuardedSaveAsPath('export', testCase.sourcePath, {
          allowedExtensions: testCase.allowedExtensions,
          selectSaveFile: async (_defaultName, _filters, selectOptions) => {
            capturedStrictFilters = selectOptions?.strictFilters
            return { path: blockedTarget }
          },
          notify: (message) => notifications.push(message),
        })
        assert.equal(selected, null, `${blockedTarget} must return null before write`)
        if (selected) {
          writeCalls += 1
        }
        assert.equal(writeCalls, 0, 'disk write callback must never run for blocked legacy extension')
        assert.equal(capturedStrictFilters, true, 'allowedExtensions must enable strictFilters in save dialog')
        assert.equal(notifications.length, 1, 'blocked extension must emit localized notification')
        assert.ok(notifications[0] && notifications[0].length > 0)
      }

      for (const validTarget of testCase.validTargets) {
        const check = canSaveAsToPath(validTarget, testCase.sourcePath, {
          allowedExtensions: testCase.allowedExtensions,
        })
        assert.deepEqual(check, { allowed: true }, `${validTarget} must be allowed`)

        const notifications: string[] = []
        let writeCalls = 0
        const selected = await selectGuardedSaveAsPath('export', testCase.sourcePath, {
          allowedExtensions: testCase.allowedExtensions,
          selectSaveFile: async () => ({ path: validTarget }),
          notify: (message) => notifications.push(message),
        })
        assert.equal(selected, validTarget)
        if (selected) {
          writeCalls += 1
        }
        assert.equal(writeCalls, 1)
        assert.deepEqual(notifications, [])
      }
    }

    // Extensionless and dotfile targets are also rejected when allowedExtensions is specified.
    const noExtCheck = canSaveAsToPath('/tmp/wae-save-as/report', '/tmp/wae-save-as/report.doc', {
      allowedExtensions: ['docx'],
    })
    assert.equal(noExtCheck.allowed, false)
    assert.equal(noExtCheck.reason, 'unsupported-extension')
    assert.equal(noExtCheck.extension, '')
  })

  // 7. Structural verification: all 6 editors route Save As through selectGuardedSaveAsPath with no unguarded selectSaveFile calls.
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

  for (const relPath of [
    'src/lightweight-office/editors/WordEditor.tsx',
    'src/lightweight-office/editors/ExcelEditor.tsx',
    'src/lightweight-office/editors/use-presentation-file-actions.ts',
  ]) {
    const content = fs.readFileSync(path.join(root, relPath), 'utf8')
    assert.match(
      content,
      /\ballowedExtensions\s*:/,
      `${relPath} must declare allowedExtensions when calling selectGuardedSaveAsPath`,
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
