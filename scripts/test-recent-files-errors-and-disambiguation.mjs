/**
 * Unit & regression tests for:
 * 1. RecentFiles & RecentFileDialogs IPC rejection handling (rename, delete, copyToClipboard)
 *    with zero unhandled Promise rejections, user-visible error feedback, and recent-list refresh
 *    on `access-denied` / `not-found`.
 * 2. Same-name / different-directory path disambiguation in RecentFileRow, RenameDialog, and
 *    delete ConfirmDialog (compact unique rows, always-shown parent directory in destructive delete).
 *
 * Run: node --import tsx scripts/test-recent-files-errors-and-disambiguation.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const unhandledRejections = []
process.on('unhandledRejection', (reason) => {
  unhandledRejections.push(reason)
})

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

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function createReactHookHarness() {
  let hookIndex = 0
  const hooks = []
  let pendingEffects = []
  const cleanups = new Map()

  const ReactMock = {
    Fragment: Symbol.for('react.fragment'),
    Suspense: ({ children }) => children ?? null,
    lazy(loader) {
      let Resolved = null
      const LazyStub = (props) => (Resolved ? Resolved(props) : { type: LazyStub, props })
      LazyStub._loader = loader
      return LazyStub
    },
    memo(component) {
      const wrapper = (props) => component(props)
      wrapper.$$typeof = Symbol.for('react.memo')
      wrapper.type = component
      return wrapper
    },
    useState(initial) {
      const idx = hookIndex++
      if (!(idx in hooks)) {
        hooks[idx] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (next) => {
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
    useMemo(factory, deps) {
      const idx = hookIndex++
      const prev = hooks[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((dep, i) => !Object.is(dep, prev.deps[i]))
      if (changed) {
        hooks[idx] = { value: factory(), deps }
      }
      return hooks[idx].value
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
    for (const cleanup of cleanups.values()) {
      cleanup()
    }
    cleanups.clear()
  }

  return { ReactMock, jsxRuntime, render, unmount }
}

const documentTabsMod = loadModuleFromTs(
  path.join(root, 'src/lightweight-office/document-tabs.ts'),
  () => {
    throw new Error('document-tabs.ts must have zero external imports')
  },
)

function resolveMutationKeyStub(code) {
  switch (code) {
    case 'file-open':
      return 'recentFiles.errorFileOpen'
    case 'name-exists':
      return 'recentFiles.errorNameExists'
    case 'invalid-name':
      return 'recentFiles.errorInvalidName'
    case 'not-found':
      return 'recentFiles.errorNotFound'
    default:
      return 'recentFiles.errorOperationFailed'
  }
}

function createDialogsEnv({ copyToClipboard } = {}) {
  const harness = createReactHookHarness()
  const iconStub = () => null
  const prevDocument = globalThis.document
  globalThis.document = { body: {} }

  const dialogs = loadModuleFromTs(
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
          executeHistoryRestore: async () => ({ ok: true }),
          resolveFileMutationErrorKey: resolveMutationKeyStub,
        }
      }
      if (specifier === '@/platform') {
        return {
          desktopApi: {
            files: {
              historyList: async () => [],
              historyRestore: async () => ({ success: true }),
              copyToClipboard: copyToClipboard ?? (async () => ({ success: true })),
            },
          },
        }
      }
      throw new Error(`Unexpected import in RecentFileDialogs: ${specifier}`)
    },
  )

  return {
    ...dialogs,
    harness,
    cleanup: () => {
      harness.unmount()
      globalThis.document = prevDocument
    },
  }
}

function createRecentFilesEnv({
  filesApi = {},
  initialRecentFiles = [],
} = {}) {
  const harness = createReactHookHarness()
  const iconStub = () => null
  const storeState = {
    recentFiles: initialRecentFiles,
    setRecentFiles(next) {
      storeState.recentFiles = next
    },
  }

  const RecentFileContextMenuStub = (props) => ({ type: 'RecentFileContextMenuStub', props })

  const { RecentFiles } = loadModuleFromTs(
    path.join(root, 'src/components/file-manager/RecentFiles.tsx'),
    (specifier) => {
      if (specifier === 'react') return harness.ReactMock
      if (specifier === 'react/jsx-runtime') return harness.jsxRuntime
      if (specifier === 'lucide-react') return { Check: iconStub, Clock: iconStub, MoreHorizontal: iconStub }
      if (specifier === '@/lib/utils') {
        return {
          cn: (...parts) => parts.filter(Boolean).join(' '),
          formatDate: (v) => `date:${v}`,
        }
      }
      if (specifier === '@/lib/i18n/runtime') {
        return {
          useTranslation: () => ({
            language: 'en',
            t: (key, params) => (params?.name ? `${key}:${params.name}` : key),
          }),
        }
      }
      if (specifier === '@/stores/file.store') {
        return {
          useFileStore: (selector) => selector(storeState),
        }
      }
      if (specifier === './FileIcon') return { FileIcon: iconStub }
      if (specifier === './file-list-row-styles') return { FILE_LIST_ROW_HOVER_BORDER: 'hover-border' }
      if (specifier === './file-mutation-guard') {
        return {
          isOpenInEditor: () => false,
          resolveFileMutationErrorKey: resolveMutationKeyStub,
        }
      }
      if (specifier === './RecentFileContextMenu') {
        return { RecentFileContextMenu: RecentFileContextMenuStub }
      }
      if (specifier === '@/lib/agent-attachments') {
        return { createAgentAttachment: () => ({}), writeAgentAttachmentDragData: () => {} }
      }
      if (specifier === '@/lightweight-office/document-tabs') return documentTabsMod
      if (specifier === '@/lightweight-office/utils/editor-preload') {
        return { cancelHoverEditorPreload: () => {}, scheduleHoverEditorPreload: () => {} }
      }
      if (specifier === '@/platform') {
        return {
          desktopApi: {
            files: {
              stat: async () => ({ exists: true, size: 10, modifiedAt: 1, createdAt: 1, extension: 'docx' }),
              rename: async () => ({ success: true }),
              delete: async () => ({ success: true }),
              getRecent: async () => [],
              showInFolder: async () => ({ success: true }),
              removeRecent: async () => [],
              ...filesApi,
            },
          },
        }
      }
      throw new Error(`Unexpected import in RecentFiles: ${specifier}`)
    },
  )

  return {
    RecentFiles,
    RecentFileContextMenuStub,
    harness,
    storeState,
    cleanup: () => {
      harness.unmount()
    },
  }
}

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

test('RenameDialog renders parent directory for same-name files and catches direct onSubmit rejection', async () => {
  const env = createDialogsEnv()
  try {
    const fileAlpha = { path: '/projects/alpha/report.docx', name: 'report.docx', openedAt: 1 }
    const fileBeta = { path: '/projects/beta/report.docx', name: 'report.docx', openedAt: 2 }

    let tree = env.harness.render(env.RenameDialog, {
      file: fileAlpha,
      onClose: () => {},
      onSubmit: () => Promise.reject(Object.assign(new Error('revoked'), { code: 'access-denied' })),
    })
    const pathElAlpha = findElements(tree, (el) => el.props?.['data-testid'] === 'rename-dialog-file-path')
    assert.equal(pathElAlpha.length, 1)
    assert.equal(collectText(pathElAlpha[0]), '/projects/alpha')
    assert.equal(pathElAlpha[0].props.title, '/projects/alpha/report.docx')

    const confirmBtn = findElements(
      tree,
      (el) => typeof el.props?.onClick === 'function' && collectText(el) === 'recentFiles.confirm',
    )[0]
    assert.ok(confirmBtn, 'confirm button must exist in RenameDialog')
    confirmBtn.props.onClick()
    await flushMicrotasks()

    tree = env.harness.render(env.RenameDialog, {
      file: fileAlpha,
      onClose: () => {},
      onSubmit: () => Promise.reject(Object.assign(new Error('revoked'), { code: 'access-denied' })),
    })
    const alerts = findElements(tree, (el) => el.props?.role === 'alert')
    assert.equal(alerts.length, 1, 'RenameDialog must display role="alert" on rejected onSubmit')
    assert.equal(collectText(alerts[0]), 'recentFiles.errorOperationFailed')

    const confirmBtnAfter = findElements(
      tree,
      (el) => typeof el.props?.onClick === 'function' && collectText(el) === 'recentFiles.confirm',
    )[0]
    assert.equal(confirmBtnAfter.props.disabled, false, 'busy flag must reset after rejection')

    // Distinct directory for same-name fileBeta
    const envBeta = createDialogsEnv()
    try {
      const betaTree = envBeta.harness.render(envBeta.RenameDialog, {
        file: fileBeta,
        onClose: () => {},
        onSubmit: async () => null,
      })
      const pathElBeta = findElements(betaTree, (el) => el.props?.['data-testid'] === 'rename-dialog-file-path')
      assert.equal(pathElBeta.length, 1)
      assert.equal(collectText(pathElBeta[0]), '/projects/beta')
      assert.equal(pathElBeta[0].props.title, '/projects/beta/report.docx')
    } finally {
      envBeta.cleanup()
    }
  } finally {
    env.cleanup()
  }
})

test('ConfirmDialog renders parent directory and catches onConfirm rejection without unhandledRejection', async () => {
  const env = createDialogsEnv()
  try {
    let tree = env.harness.render(env.ConfirmDialog, {
      title: 'recentFiles.deleteTitle',
      message: 'Delete report.docx?',
      filePath: '/projects/alpha/report.docx',
      confirmLabel: 'recentFiles.deleteConfirm',
      danger: true,
      onCancel: () => {},
      onConfirm: () => Promise.reject(Object.assign(new Error('missing'), { code: 'not-found' })),
    })

    const pathEl = findElements(tree, (el) => el.props?.['data-testid'] === 'confirm-dialog-file-path')
    assert.equal(pathEl.length, 1)
    assert.equal(collectText(pathEl[0]), '/projects/alpha')
    assert.equal(pathEl[0].props.title, '/projects/alpha/report.docx')

    const confirmBtn = findElements(
      tree,
      (el) => typeof el.props?.onClick === 'function' && collectText(el) === 'recentFiles.deleteConfirm',
    )[0]
    assert.ok(confirmBtn, 'confirm button must exist in ConfirmDialog')
    confirmBtn.props.onClick()
    await flushMicrotasks()

    tree = env.harness.render(env.ConfirmDialog, {
      title: 'recentFiles.deleteTitle',
      message: 'Delete report.docx?',
      filePath: '/projects/alpha/report.docx',
      confirmLabel: 'recentFiles.deleteConfirm',
      danger: true,
      onCancel: () => {},
      onConfirm: () => Promise.reject(Object.assign(new Error('missing'), { code: 'not-found' })),
    })
    const alerts = findElements(tree, (el) => el.props?.role === 'alert')
    assert.equal(alerts.length, 1, 'ConfirmDialog must display role="alert" on rejected onConfirm')
    assert.equal(collectText(alerts[0]), 'recentFiles.errorNotFound')

    const confirmBtnAfter = findElements(
      tree,
      (el) => typeof el.props?.onClick === 'function' && collectText(el) === 'recentFiles.deleteConfirm',
    )[0]
    assert.equal(confirmBtnAfter.props.disabled, false, 'busy flag must reset after ConfirmDialog rejection')
  } finally {
    env.cleanup()
  }
})

test('ShareDialog.copyFile catches IPC rejection, displays error alert, and refreshes recent files on access-denied/not-found', async () => {
  for (const [code, expectedKey] of [
    ['access-denied', 'recentFiles.errorOperationFailed'],
    ['not-found', 'recentFiles.errorNotFound'],
  ]) {
    let refreshCount = 0
    let closed = false
    const env = createDialogsEnv({
      copyToClipboard: () => Promise.reject(Object.assign(new Error(`ipc ${code}`), { code })),
    })
    try {
      const files = [{ path: '/projects/alpha/report.docx', name: 'report.docx', openedAt: 1 }]
      let tree = env.harness.render(env.ShareDialog, {
        files,
        onRefreshRecent: async () => {
          refreshCount += 1
        },
        onClose: () => {
          closed = true
        },
      })

      const copyFileBtn = findElements(
        tree,
        (el) => el.type === 'button' && collectText(el).includes('recentFiles.shareCopyFile'),
      )[0]
      assert.ok(copyFileBtn, 'copyFile button must exist')
      copyFileBtn.props.onClick()
      await flushMicrotasks()

      tree = env.harness.render(env.ShareDialog, {
        files,
        onRefreshRecent: async () => {
          refreshCount += 1
        },
        onClose: () => {
          closed = true
        },
      })
      const alerts = findElements(tree, (el) => el.props?.role === 'alert')
      assert.equal(alerts.length, 1, `ShareDialog must show error alert for ${code}`)
      assert.equal(collectText(alerts[0]), expectedKey)
      assert.equal(refreshCount, 1, `ShareDialog must trigger onRefreshRecent for ${code}`)
      assert.equal(closed, false, 'ShareDialog must stay open on copyFile failure')
      assert.ok(!collectText(tree).includes('recentFiles.shareCopied'), 'ShareDialog must not show copied state on failure')
    } finally {
      env.cleanup()
    }
  }
})

test('RecentFiles disambiguates same-name rows, omits subtitle for unique files, and sets title={file.path}', () => {
  const files = [
    { path: '/projects/alpha/report.docx', name: 'report.docx', openedAt: 3 },
    { path: '/projects/beta/report.docx', name: 'report.docx', openedAt: 2 },
    { path: '/projects/gamma/unique.docx', name: 'unique.docx', openedAt: 1 },
  ]
  const env = createRecentFilesEnv({ initialRecentFiles: files })
  try {
    const tree = env.harness.render(env.RecentFiles, { files, onOpen: () => {} })
    // Expand memoized RecentFileRow elements
    const rowComponents = findElements(tree, (el) => typeof el.type === 'function' && el.type.displayName === 'RecentFileRow')
    assert.equal(rowComponents.length, 3)

    const renderedRows = rowComponents.map((rowEl) => rowEl.type(rowEl.props))
    assert.equal(renderedRows[0].props.title, '/projects/alpha/report.docx')
    assert.equal(renderedRows[1].props.title, '/projects/beta/report.docx')
    assert.equal(renderedRows[2].props.title, '/projects/gamma/unique.docx')

    const disambig0 = findElements(renderedRows[0], (el) => el.props?.['data-testid'] === 'recent-file-disambiguation')
    const disambig1 = findElements(renderedRows[1], (el) => el.props?.['data-testid'] === 'recent-file-disambiguation')
    const disambig2 = findElements(renderedRows[2], (el) => el.props?.['data-testid'] === 'recent-file-disambiguation')

    assert.equal(disambig0.length, 1)
    assert.equal(collectText(disambig0[0]), 'alpha')
    assert.equal(disambig1.length, 1)
    assert.equal(collectText(disambig1[0]), 'beta')
    assert.equal(disambig2.length, 0, 'unique filename row must stay compact without extra directory subtitle')

    // Accessibility: row is a div[role="option"], not a button wrapping buttons
    for (const row of renderedRows) {
      assert.equal(row.type, 'div')
      assert.equal(row.props.role, 'option')
      const buttons = findElements(row, (el) => el.type === 'button')
      for (const btn of buttons) {
        const nestedButtons = findElements(btn.props.children, (el) => el.type === 'button')
        assert.equal(nestedButtons.length, 0, 'no nested interactive buttons allowed')
      }
    }
  } finally {
    env.cleanup()
  }
})

test('RecentFiles submitRename catches access-denied/not-found rejections, refreshes recent list, and returns error message', async () => {
  for (const [code, expectedMessage] of [
    ['access-denied', 'recentFiles.errorOperationFailed'],
    ['not-found', 'recentFiles.errorNotFound'],
  ]) {
    const fileA = { path: '/projects/alpha/report.docx', name: 'report.docx', openedAt: 2 }
    const fileB = { path: '/projects/beta/report.docx', name: 'report.docx', openedAt: 1 }
    const refreshedList = [fileB]
    let getRecentCalls = 0

    const env = createRecentFilesEnv({
      initialRecentFiles: [fileA, fileB],
      filesApi: {
        rename: () => Promise.reject(Object.assign(new Error(`rename ${code}`), { code })),
        getRecent: async () => {
          getRecentCalls += 1
          return refreshedList
        },
      },
    })
    try {
      let tree = env.harness.render(env.RecentFiles, { onOpen: () => {} })
      const row0 = findElements(tree, (el) => typeof el.type === 'function' && el.type.displayName === 'RecentFileRow')[0]
      row0.props.onContextMenu({ preventDefault() {}, clientX: 10, clientY: 10 }, fileA)

      tree = env.harness.render(env.RecentFiles, { onOpen: () => {} })
      const contextMenuEl = findElements(tree, (el) => el.type === env.RecentFileContextMenuStub)[0]
      assert.ok(contextMenuEl, 'context menu must open')
      contextMenuEl.props.onAction('rename')
      await flushMicrotasks()

      tree = env.harness.render(env.RecentFiles, { onOpen: () => {} })
      const renameDialogEl = findElements(tree, (el) => typeof el.props?.onSubmit === 'function' && el.props?.file?.path === fileA.path)[0]
      assert.ok(renameDialogEl, 'RenameDialog must be rendered after rename action')

      const errorMessage = await renameDialogEl.props.onSubmit('renamed.docx')
      await flushMicrotasks()

      assert.equal(errorMessage, expectedMessage)
      assert.equal(getRecentCalls, 1, `submitRename must refresh recent list on ${code}`)
      assert.deepEqual(env.storeState.recentFiles, refreshedList)
    } finally {
      env.cleanup()
    }
  }
})

test('RecentFiles confirmDelete passes filePath to ConfirmDialog, catches access-denied/not-found rejections, refreshes recent list, and shows error MessageDialog', async () => {
  for (const [code, expectedMessage] of [
    ['access-denied', 'recentFiles.errorOperationFailed'],
    ['not-found', 'recentFiles.errorNotFound'],
  ]) {
    const fileUnique = { path: '/projects/alpha/unique.docx', name: 'unique.docx', openedAt: 1 }
    const refreshedList = []
    let getRecentCalls = 0

    const env = createRecentFilesEnv({
      initialRecentFiles: [fileUnique],
      filesApi: {
        delete: () => Promise.reject(Object.assign(new Error(`delete ${code}`), { code })),
        getRecent: async () => {
          getRecentCalls += 1
          return refreshedList
        },
      },
    })
    try {
      let tree = env.harness.render(env.RecentFiles, { onOpen: () => {} })
      const row0 = findElements(tree, (el) => typeof el.type === 'function' && el.type.displayName === 'RecentFileRow')[0]
      row0.props.onContextMenu({ preventDefault() {}, clientX: 10, clientY: 10 }, fileUnique)

      tree = env.harness.render(env.RecentFiles, { onOpen: () => {} })
      const contextMenuEl = findElements(tree, (el) => el.type === env.RecentFileContextMenuStub)[0]
      assert.ok(contextMenuEl, 'context menu must open')
      contextMenuEl.props.onAction('delete')
      await flushMicrotasks()

      tree = env.harness.render(env.RecentFiles, { onOpen: () => {} })
      const confirmDialogEl = findElements(tree, (el) => typeof el.props?.onConfirm === 'function' && el.props?.danger === true)[0]
      assert.ok(confirmDialogEl, 'ConfirmDialog must be rendered after delete action')
      assert.equal(
        confirmDialogEl.props.filePath,
        fileUnique.path,
        'delete ConfirmDialog must always receive filePath even for unique filenames',
      )

      await confirmDialogEl.props.onConfirm()
      await flushMicrotasks()

      tree = env.harness.render(env.RecentFiles, { onOpen: () => {} })
      const messageDialogEl = findElements(
        tree,
        (el) => el.props?.title === 'recentFiles.deleteTitle' && el.props?.message === expectedMessage,
      )
      assert.equal(messageDialogEl.length, 1, `MessageDialog must display ${expectedMessage} for ${code}`)
      assert.equal(getRecentCalls, 1, `confirmDelete must refresh recent list on ${code}`)
      assert.deepEqual(env.storeState.recentFiles, refreshedList)
    } finally {
      env.cleanup()
    }
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    await flushMicrotasks()
    assert.equal(
      unhandledRejections.length,
      0,
      `Expected zero unhandled rejections during "${name}", got: ${unhandledRejections.map(String).join(', ')}`,
    )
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
