/**
 * Unit & regression tests for:
 * 1. Minimal path disambiguation in document-tabs.ts (computeTabDisambiguations, getParentDirectoryPath)
 * 2. DocumentTabBar disambiguation rendering & close button aria-label
 * 3. SaveConfirmDialog parent-directory subtitle rendering
 * 4. HistoryDialog path header, path-switch state reset, and unmount/path-switch restore guards
 * 5. RecentFiles key={dialog.file.path} and LightweightDocumentEditor SaveConfirmDialog filePath wiring
 *
 * Run: node --import tsx scripts/test-path-disambiguation-and-history-guard.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'
import {
  computeTabDisambiguations,
  getParentDirectoryPath,
} from '../src/lightweight-office/document-tabs.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function loadModuleFromTs(filePath, customRequire) {
  const source = fs.readFileSync(filePath, 'utf8')
  const { code } = transformSync(source, {
    loader: filePath.endsWith('.tsx') ? 'tsx' : 'ts',
    format: 'cjs',
    jsx: 'automatic',
    sourcefile: filePath,
  })
  const mod = { exports: {} }
  const fn = new Function('require', 'module', 'exports', code)
  fn(customRequire, mod, mod.exports)
  return mod.exports
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.props && 'children' in node.props) {
    findElements(node.props.children, predicate, out)
  }
  return out
}

function collectText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (typeof node === 'object' && node.props && 'children' in node.props) {
    return collectText(node.props.children)
  }
  return ''
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createReactHookHarness() {
  let hookIndex = 0
  const hooks = []
  let pendingEffects = []
  const cleanups = new Map()
  let mounted = true
  let postUnmountStateUpdates = 0

  const ReactMock = {
    Fragment: Symbol.for('react.fragment'),
    memo(component) {
      return { $$typeof: Symbol.for('react.memo'), type: component }
    },
    useState(initial) {
      const idx = hookIndex++
      if (!(idx in hooks)) {
        hooks[idx] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (next) => {
        if (!mounted) {
          postUnmountStateUpdates += 1
        }
        hooks[idx] = typeof next === 'function' ? next(hooks[idx]) : next
      }
      return [hooks[idx], setState]
    },
    useRef(initial) {
      const idx = hookIndex++
      if (!(idx in hooks)) {
        hooks[idx] = { current: initial }
      }
      return hooks[idx]
    },
    useCallback(fn) {
      const idx = hookIndex++
      hooks[idx] = fn
      return hooks[idx]
    },
    useEffect(setup, deps) {
      const idx = hookIndex++
      const prev = hooks[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((dep, i) => !Object.is(dep, prev.deps[i]))
      if (changed) {
        pendingEffects.push({ idx, setup, deps })
      }
    },
  }

  const jsxRuntime = {
    Fragment: ReactMock.Fragment,
    jsx(type, props, key) {
      return { type, props: props ?? {}, key }
    },
    jsxs(type, props, key) {
      return { type, props: props ?? {}, key }
    },
  }

  function render(Component, props) {
    hookIndex = 0
    pendingEffects = []
    const fn = typeof Component === 'function' ? Component : Component.type
    const tree = fn(props)
    const effectsToRun = pendingEffects
    pendingEffects = []
    for (const effect of effectsToRun) {
      const prevCleanup = cleanups.get(effect.idx)
      if (typeof prevCleanup === 'function') {
        prevCleanup()
        cleanups.delete(effect.idx)
      }
      const cleanup = effect.setup()
      hooks[effect.idx] = { deps: effect.deps }
      if (typeof cleanup === 'function') {
        cleanups.set(effect.idx, cleanup)
      }
    }
    return tree
  }

  function unmount() {
    mounted = false
    for (const cleanup of cleanups.values()) {
      cleanup()
    }
    cleanups.clear()
  }

  return {
    ReactMock,
    jsxRuntime,
    render,
    unmount,
    getPostUnmountStateUpdates: () => postUnmountStateUpdates,
  }
}

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

// 1. Pure disambiguation tests
test('computeTabDisambiguations resolves POSIX sibling directories', () => {
  const result = computeTabDisambiguations([
    { id: 't1', name: 'report.docx', path: '/a/b/report.docx' },
    { id: 't2', name: 'report.docx', path: '/a/c/report.docx' },
  ])
  assert.deepEqual(result, { t1: 'b', t2: 'c' })
})

test('computeTabDisambiguations resolves Windows directories', () => {
  const result = computeTabDisambiguations([
    { id: 'w1', name: 'doc.md', path: 'C:\\p1\\doc.md' },
    { id: 'w2', name: 'doc.md', path: 'C:\\p2\\doc.md' },
  ])
  assert.deepEqual(result, { w1: 'p1', w2: 'p2' })
})

test('computeTabDisambiguations walks up to first differing ancestor and compacts deep paths', () => {
  const twoLevel = computeTabDisambiguations([
    { id: 'p1', name: 'index.ts', path: '/projA/src/index.ts' },
    { id: 'p2', name: 'index.ts', path: '/projB/src/index.ts' },
  ])
  assert.deepEqual(twoLevel, { p1: 'projA/src', p2: 'projB/src' })

  const deepNested = computeTabDisambiguations([
    { id: 'd1', name: 'index.ts', path: '/projA/pkg/deep/nested/src/index.ts' },
    { id: 'd2', name: 'index.ts', path: '/projB/pkg/deep/nested/src/index.ts' },
  ])
  assert.deepEqual(deepNested, { d1: 'projA/…/src', d2: 'projB/…/src' })
})

test('computeTabDisambiguations applies truncation guard for very long directory names', () => {
  const result = computeTabDisambiguations(
    [
      { id: 'l1', name: 'spec.md', path: '/very-long-workspace-alpha-directory/spec.md' },
      { id: 'l2', name: 'spec.md', path: '/very-long-workspace-beta-directory/spec.md' },
    ],
    18,
  )
  assert.equal(result.l1.length, 18)
  assert.equal(result.l2.length, 18)
  assert.ok(result.l1.endsWith('…'))
  assert.ok(result.l2.endsWith('…'))
})

test('computeTabDisambiguations returns empty object when there is no same-name conflict', () => {
  assert.deepEqual(
    computeTabDisambiguations([
      { id: 'u1', name: 'alpha.docx', path: '/dirA/alpha.docx' },
      { id: 'u2', name: 'beta.docx', path: '/dirB/beta.docx' },
    ]),
    {},
  )
  // Same path duplicated should not produce spurious disambiguation
  assert.deepEqual(
    computeTabDisambiguations([
      { id: 's1', name: 'report.docx', path: '/dirA/report.docx' },
      { id: 's2', name: 'report.docx', path: '/dirA/report.docx' },
    ]),
    {},
  )
})

test('computeTabDisambiguations handles case-insensitive filenames and root-level files', () => {
  const caseFold = computeTabDisambiguations([
    { id: 'c1', name: 'Report.docx', path: '/dirA/Report.docx' },
    { id: 'c2', name: 'report.docx', path: '/dirB/report.docx' },
  ])
  assert.deepEqual(caseFold, { c1: 'dirA', c2: 'dirB' })

  const rootVsSub = computeTabDisambiguations([
    { id: 'r1', name: 'report.docx', path: '/report.docx' },
    { id: 'r2', name: 'report.docx', path: '/dirA/report.docx' },
  ])
  assert.deepEqual(rootVsSub, { r1: '/', r2: 'dirA' })
})

test('getParentDirectoryPath extracts POSIX and Windows parent directories cleanly', () => {
  assert.equal(getParentDirectoryPath('/a/b/report.docx'), '/a/b')
  assert.equal(getParentDirectoryPath('/report.docx'), '/')
  assert.equal(getParentDirectoryPath('C:\\p1\\doc.md'), 'C:\\p1')
  assert.equal(getParentDirectoryPath('C:\\doc.md'), 'C:\\')
  assert.equal(getParentDirectoryPath('report.docx'), null)
  assert.equal(getParentDirectoryPath(undefined), null)
})

// 2. DocumentTabBar rendering test
test('DocumentTabBar renders disambiguation suffix and updates close button aria-label only on conflict', () => {
  const harness = createReactHookHarness()
  const documentTabsMod = loadModuleFromTs(
    path.join(root, 'src/lightweight-office/document-tabs.ts'),
    () => {
      throw new Error('document-tabs.ts must have zero external imports')
    },
  )
  const passthrough = ({ children }) => children ?? null
  const iconStub = () => null
  const { DocumentTabBar } = loadModuleFromTs(
    path.join(root, 'src/lightweight-office/components/DocumentTabBar.tsx'),
    (specifier) => {
      if (specifier === 'react') return harness.ReactMock
      if (specifier === 'react/jsx-runtime') return harness.jsxRuntime
      if (specifier === 'lucide-react') return { FileText: iconStub, Plus: iconStub, X: iconStub }
      if (specifier === '@/lib/i18n/runtime') {
        return {
          useTranslation: () => ({
            t: (key, params) => (params?.name ? `${key}:${params.name}` : key),
          }),
        }
      }
      if (specifier === '@/lib/code-official-icons') return { CodeOfficialIcon: iconStub }
      if (specifier === '@/components/ui/tooltip') {
        return {
          Tooltip: passthrough,
          TooltipContent: () => null,
          TooltipProvider: passthrough,
          TooltipTrigger: passthrough,
        }
      }
      if (specifier === '@/lib/utils') {
        return { cn: (...parts) => parts.filter(Boolean).join(' ') }
      }
      if (specifier === '../document-tabs') return documentTabsMod
      if (specifier === '@/lib/agent-attachments') {
        return { createAgentAttachment: () => ({}) }
      }
      if (specifier === '@/lib/pointer-drag') {
        return {
          clearAgentAttachmentDropHover: () => {},
          commitAgentAttachmentDrop: () => false,
          startPointerDrag: () => null,
          updateAgentAttachmentDropHover: () => false,
        }
      }
      throw new Error(`Unexpected import in DocumentTabBar: ${specifier}`)
    },
  )

  const conflictTree = harness.render(DocumentTabBar, {
    tabs: [
      { id: 't1', name: 'report.docx', path: '/a/b/report.docx' },
      { id: 't2', name: 'report.docx', path: '/a/c/report.docx' },
    ],
    activeTabId: 't1',
    onSelect: () => {},
    onClose: () => {},
    onReorder: () => {},
  })

  const badge1 = findElements(conflictTree, (el) => el.props?.['data-testid'] === 'document-tab-disambiguation-t1')
  const badge2 = findElements(conflictTree, (el) => el.props?.['data-testid'] === 'document-tab-disambiguation-t2')
  assert.equal(badge1.length, 1)
  assert.equal(badge2.length, 1)
  assert.equal(collectText(badge1[0]), 'b')
  assert.equal(collectText(badge2[0]), 'c')

  const closeButtons = findElements(
    conflictTree,
    (el) => el.type === 'button' && typeof el.props?.['aria-label'] === 'string' && el.props['aria-label'].startsWith('notepad.closeFile:'),
  )
  assert.deepEqual(
    closeButtons.map((btn) => btn.props['aria-label']),
    ['notepad.closeFile:report.docx (b)', 'notepad.closeFile:report.docx (c)'],
  )

  const uniqueTree = harness.render(DocumentTabBar, {
    tabs: [
      { id: 't1', name: 'report.docx', path: '/a/b/report.docx' },
      { id: 't2', name: 'notes.docx', path: '/a/c/notes.docx' },
    ],
    activeTabId: 't1',
    onSelect: () => {},
    onClose: () => {},
    onReorder: () => {},
  })
  const noBadges = findElements(
    uniqueTree,
    (el) => typeof el.props?.['data-testid'] === 'string' && el.props['data-testid'].startsWith('document-tab-disambiguation-'),
  )
  assert.equal(noBadges.length, 0)
  const uniqueCloseButtons = findElements(
    uniqueTree,
    (el) => el.type === 'button' && typeof el.props?.['aria-label'] === 'string' && el.props['aria-label'].startsWith('notepad.closeFile:'),
  )
  assert.deepEqual(
    uniqueCloseButtons.map((btn) => btn.props['aria-label']),
    ['notepad.closeFile:report.docx', 'notepad.closeFile:notes.docx'],
  )
  harness.unmount()
})

// 3. SaveConfirmDialog path context test
test('SaveConfirmDialog displays parent directory subtitle when filePath is provided', () => {
  const harness = createReactHookHarness()
  const documentTabsMod = loadModuleFromTs(
    path.join(root, 'src/lightweight-office/document-tabs.ts'),
    () => {
      throw new Error('document-tabs.ts must have zero external imports')
    },
  )
  const iconStub = () => null
  const prevWindow = globalThis.window
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  }
  try {
    const { SaveConfirmDialog } = loadModuleFromTs(
      path.join(root, 'src/lightweight-office/components/SaveConfirmDialog.tsx'),
      (specifier) => {
        if (specifier === 'react') return harness.ReactMock
        if (specifier === 'react/jsx-runtime') return harness.jsxRuntime
        if (specifier === 'lucide-react') return { TriangleAlert: iconStub, X: iconStub }
        if (specifier === '@/lib/i18n/runtime') return { useTranslation: () => ({ language: 'en', t: (k) => k }) }
        if (specifier === '@/lib/use-modal-dialog') return { useModalDialog: () => ({ current: null }) }
        if (specifier === '@/lib/ime') return { isImeComposing: () => false }
        if (specifier === '../document-tabs') return documentTabsMod
        throw new Error(`Unexpected import in SaveConfirmDialog: ${specifier}`)
      },
    )

    const withPathTree = harness.render(SaveConfirmDialog, {
      fileName: 'report.docx',
      filePath: '/dirA/report.docx',
      isOpen: true,
      onSave: () => {},
      onDontSave: () => {},
      onCancel: () => {},
    })
    const pathNodes = findElements(withPathTree, (el) => el.props?.['data-testid'] === 'save-confirm-file-path')
    assert.equal(pathNodes.length, 1)
    assert.equal(collectText(pathNodes[0]), '/dirA')
    assert.equal(pathNodes[0].props.title, '/dirA/report.docx')

    const withoutPathTree = harness.render(SaveConfirmDialog, {
      fileName: 'report.docx',
      isOpen: true,
      onSave: () => {},
      onDontSave: () => {},
      onCancel: () => {},
    })
    assert.equal(
      findElements(withoutPathTree, (el) => el.props?.['data-testid'] === 'save-confirm-file-path').length,
      0,
    )
    harness.unmount()
  } finally {
    globalThis.window = prevWindow
  }
})

// 4. HistoryDialog lifecycle tests
function createHistoryDialogHarness({ historyList, executeHistoryRestore }) {
  const harness = createReactHookHarness()
  const documentTabsMod = loadModuleFromTs(
    path.join(root, 'src/lightweight-office/document-tabs.ts'),
    () => {
      throw new Error('document-tabs.ts must have zero external imports')
    },
  )
  const iconStub = () => null
  const prevDocument = globalThis.document
  globalThis.document = { body: {} }

  const { HistoryDialog } = loadModuleFromTs(
    path.join(root, 'src/components/file-manager/RecentFileDialogs.tsx'),
    (specifier) => {
      if (specifier === 'react') return harness.ReactMock
      if (specifier === 'react/jsx-runtime') return harness.jsxRuntime
      if (specifier === 'react-dom') return { createPortal: (node) => node }
      if (specifier === 'lucide-react') return { Check: iconStub, Copy: iconStub, FileText: iconStub, X: iconStub }
      if (specifier === '@/components/ui/button') {
        return { Button: ({ children, ...props }) => ({ type: 'button', props: { ...props, children } }) }
      }
      if (specifier === '@/lib/utils') {
        return {
          formatDate: (v) => String(v),
          formatFileSize: (v) => `${v}B`,
          formatShortDate: (v) => String(v),
        }
      }
      if (specifier === '@/lib/ime') return { isImeComposing: () => false }
      if (specifier === '@/lib/i18n/runtime') return { useTranslation: () => ({ language: 'en', t: (k) => k }) }
      if (specifier === '@/lib/use-modal-dialog') return { useModalDialog: () => ({ current: null }) }
      if (specifier === '@/lightweight-office/utils/file-io') return { invalidatePreparedFileCache: () => {} }
      if (specifier === '@/lightweight-office/document-tabs') return documentTabsMod
      if (specifier === './FileIcon') return { FileIcon: iconStub }
      if (specifier === './file-mutation-guard') {
        return {
          executeHistoryRestore,
          resolveFileMutationErrorKey: () => 'recentFiles.errorOperationFailed',
        }
      }
      if (specifier === '@/platform') {
        return {
          desktopApi: {
            files: {
              historyList,
              historyRestore: async () => ({ success: true }),
              copyToClipboard: async () => ({ success: true }),
            },
          },
        }
      }
      throw new Error(`Unexpected import in RecentFileDialogs: ${specifier}`)
    },
  )

  return {
    HistoryDialog,
    harness,
    cleanup: () => {
      globalThis.document = prevDocument
    },
  }
}

test('HistoryDialog shows parent directory path and resets state immediately on file.path switch', async () => {
  const listCalls = []
  const deferredA = createDeferred()
  const deferredB = createDeferred()
  const env = createHistoryDialogHarness({
    historyList: (filePath) => {
      listCalls.push(filePath)
      return filePath === '/dirA/report.docx' ? deferredA.promise : deferredB.promise
    },
    executeHistoryRestore: async () => ({ ok: true }),
  })

  try {
    const fileA = { path: '/dirA/report.docx', name: 'report.docx', openedAt: 1 }
    const fileB = { path: '/dirB/report.docx', name: 'report.docx', openedAt: 2 }

    let tree = env.harness.render(env.HistoryDialog, { file: fileA, onClose: () => {} })
    const pathElA = findElements(tree, (el) => el.props?.['data-testid'] === 'history-dialog-file-path')
    assert.equal(pathElA.length, 1)
    assert.equal(collectText(pathElA[0]), '/dirA')
    assert.equal(pathElA[0].props.title, '/dirA/report.docx')

    // Resolve fileA versions and re-render to display them
    deferredA.resolve([{ id: 'vA1', savedAt: 1000, size: 120 }])
    await Promise.resolve()
    await Promise.resolve()

    tree = env.harness.render(env.HistoryDialog, { file: fileA, onClose: () => {} })
    assert.ok(collectText(tree).includes('120B'), 'fileA version should be rendered')

    // Switch to fileB: should immediately reset versions and show /dirB
    tree = env.harness.render(env.HistoryDialog, { file: fileB, onClose: () => {} })
    // Re-render after effect state reset
    tree = env.harness.render(env.HistoryDialog, { file: fileB, onClose: () => {} })
    const pathElB = findElements(tree, (el) => el.props?.['data-testid'] === 'history-dialog-file-path')
    assert.equal(collectText(pathElB[0]), '/dirB')
    assert.ok(!collectText(tree).includes('120B'), 'stale fileA version must be cleared on path switch')

    deferredB.resolve([{ id: 'vB1', savedAt: 2000, size: 456 }])
    await Promise.resolve()
    await Promise.resolve()
    tree = env.harness.render(env.HistoryDialog, { file: fileB, onClose: () => {} })
    assert.ok(collectText(tree).includes('456B'), 'fileB version should be rendered')
    assert.deepEqual(listCalls, ['/dirA/report.docx', '/dirB/report.docx'])
    env.harness.unmount()
  } finally {
    env.cleanup()
  }
})

test('HistoryDialog unmount during in-flight restore does not update state or trigger reload()', async () => {
  const listCalls = []
  const restoreDeferred = createDeferred()
  const env = createHistoryDialogHarness({
    historyList: async (filePath) => {
      listCalls.push(filePath)
      return [{ id: 'v1', savedAt: 1000, size: 100 }]
    },
    executeHistoryRestore: () => restoreDeferred.promise,
  })

  try {
    const fileA = { path: '/dirA/report.docx', name: 'report.docx', openedAt: 1 }
    env.harness.render(env.HistoryDialog, { file: fileA, onClose: () => {} })
    await Promise.resolve()
    await Promise.resolve()

    // Re-render with loaded version list
    let tree = env.harness.render(env.HistoryDialog, { file: fileA, onClose: () => {} })
    const restoreBtn = findElements(
      tree,
      (el) => typeof el.props?.onClick === 'function' && collectText(el) === 'recentFiles.historyRestore',
    )[0]
    assert.ok(restoreBtn, 'restore button should be rendered')
    restoreBtn.props.onClick()

    // Re-render in confirmation view
    tree = env.harness.render(env.HistoryDialog, { file: fileA, onClose: () => {} })
    const confirmBtn = findElements(
      tree,
      (el) => typeof el.props?.onClick === 'function' && collectText(el) === 'recentFiles.confirm',
    )[0]
    assert.ok(confirmBtn, 'confirm button should be rendered')

    // Start async restore, then unmount before it resolves
    confirmBtn.props.onClick()
    assert.equal(listCalls.length, 1)
    env.harness.unmount()

    restoreDeferred.resolve({ ok: true })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(
      env.harness.getPostUnmountStateUpdates(),
      0,
      'unmounted HistoryDialog must not call setState after restore resolves',
    )
    assert.equal(
      listCalls.length,
      1,
      'unmounted HistoryDialog must not call reload() after restore resolves',
    )
  } finally {
    env.cleanup()
  }
})

test('HistoryDialog path switch during in-flight restore ignores stale restore outcome and reload()', async () => {
  const listCalls = []
  const restoreDeferred = createDeferred()
  const env = createHistoryDialogHarness({
    historyList: async (filePath) => {
      listCalls.push(filePath)
      return filePath === '/dirA/report.docx'
        ? [{ id: 'vA1', savedAt: 1000, size: 100 }]
        : [{ id: 'vB1', savedAt: 2000, size: 200 }]
    },
    executeHistoryRestore: () => restoreDeferred.promise,
  })

  try {
    const fileA = { path: '/dirA/report.docx', name: 'report.docx', openedAt: 1 }
    const fileB = { path: '/dirB/report.docx', name: 'report.docx', openedAt: 2 }

    env.harness.render(env.HistoryDialog, { file: fileA, onClose: () => {} })
    await Promise.resolve()
    await Promise.resolve()

    let tree = env.harness.render(env.HistoryDialog, { file: fileA, onClose: () => {} })
    const restoreBtn = findElements(
      tree,
      (el) => typeof el.props?.onClick === 'function' && collectText(el) === 'recentFiles.historyRestore',
    )[0]
    assert.ok(restoreBtn)
    restoreBtn.props.onClick()

    tree = env.harness.render(env.HistoryDialog, { file: fileA, onClose: () => {} })
    const confirmBtn = findElements(
      tree,
      (el) => typeof el.props?.onClick === 'function' && collectText(el) === 'recentFiles.confirm',
    )[0]
    assert.ok(confirmBtn)
    confirmBtn.props.onClick()

    // Switch to fileB while fileA restore is still pending
    env.harness.render(env.HistoryDialog, { file: fileB, onClose: () => {} })
    await Promise.resolve()
    await Promise.resolve()

    // Now resolve stale fileA restore
    restoreDeferred.resolve({ ok: true, historyWarning: 'stale-warning' })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    tree = env.harness.render(env.HistoryDialog, { file: fileB, onClose: () => {} })
    const text = collectText(tree)
    assert.ok(text.includes('200B'), 'fileB version list should remain intact')
    assert.ok(!text.includes('stale-warning'), 'stale restore warning must not leak onto fileB')
    assert.deepEqual(
      listCalls,
      ['/dirA/report.docx', '/dirB/report.docx'],
      'stale restore must not trigger an extra reload() for fileA',
    )
    env.harness.unmount()
  } finally {
    env.cleanup()
  }
})

test('RecentFiles passes key={dialog.file.path} and LightweightDocumentEditor passes filePath to SaveConfirmDialog', () => {
  const recentFilesSrc = fs.readFileSync(
    path.join(root, 'src/components/file-manager/RecentFiles.tsx'),
    'utf8',
  )
  assert.match(recentFilesSrc, /<HistoryDialog\s+key=\{dialog\.file\.path\}/)

  const editorSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
    'utf8',
  )
  assert.match(editorSrc, /fileName=\{savePromptTab\.name\}[\s\S]{0,80}filePath=\{savePromptTab\.path\}/)
  assert.match(editorSrc, /fileName=\{navigationPrompt\.tab\.name\}[\s\S]{0,80}filePath=\{navigationPrompt\.tab\.path\}/)
  assert.match(editorSrc, /fileName=\{guardPromptTab\.name\}[\s\S]{0,80}filePath=\{guardPromptTab\.path\}/)
})

let passed = 0
for (const { name, fn } of tests) {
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

if (process.exitCode) {
  console.error(`\n${passed}/${tests.length} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
