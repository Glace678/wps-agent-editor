import assert from 'node:assert/strict'
import { extensionOf, isSamePath, normalizePath, pathKey } from '../src/lib/path'
import { DEBUGGER_EXTENSIONS } from '../src/lightweight-office/utils/code-editor-constants'
import {
  MAX_CACHED_GRANTS,
  forgetFileGrant,
  getFileGrantId,
  registerFileGrant,
  releaseDocumentGrant,
} from '../src/platform/grants'

function withNavigatorPlatform(platform: string | undefined, fn: () => void): void {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    if (platform === undefined) {
      Object.defineProperty(globalThis, 'navigator', { value: undefined, configurable: true })
    } else {
      Object.defineProperty(globalThis, 'navigator', { value: { platform }, configurable: true })
    }
    fn()
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'navigator', prevDescriptor)
    } else {
      delete (globalThis as { navigator?: unknown }).navigator
    }
  }
}

// 1. Promoting a ticket that was echoed under browse to document removes the
// duplicate browse fallback so closing the tab drops the promoted ticket cleanly.
{
  const path = '/workspace/a.docx'
  try {
    registerFileGrant({ path, grantId: 'g-1' }, 'browse')
    registerFileGrant({ path, grantId: 'g-1' }, 'document')
    releaseDocumentGrant(path)
    assert.equal(getFileGrantId(path), undefined)
  } finally {
    forgetFileGrant(path)
  }
}

// 1b. Passive echo of an active document grant as browse must not overwrite an
// existing distinct browse grant.
{
  const path = '/workspace/echo.docx'
  try {
    registerFileGrant({ path, grantId: 'browse-1' }, 'browse')
    registerFileGrant({ path, grantId: 'doc-1' }, 'document')
    registerFileGrant({ path, grantId: 'doc-1' }, 'browse')
    releaseDocumentGrant(path)
    assert.equal(getFileGrantId(path), 'browse-1')
  } finally {
    forgetFileGrant(path)
  }
}

// 2. Windows UNC path preservation in normalizePath and pathKey.
{
  assert.equal(
    normalizePath('\\\\server\\share\\file.docx'),
    '//server/share/file.docx',
  )
  assert.equal(
    normalizePath('\\\\server\\\\share///nested//file.docx'),
    '//server/share/nested/file.docx',
  )
  assert.equal(normalizePath('\\\\server\\share'), '//server/share')
  assert.equal(
    pathKey('\\\\server\\share\\file.docx'),
    '//server/share/file.docx',
  )

  withNavigatorPlatform('Win32', () => {
    assert.equal(
      pathKey('\\\\SERVER\\Share\\File.docx'),
      '//server/share/file.docx',
    )
    assert.equal(
      isSamePath('\\\\SERVER\\Share\\Dir', '//server/share/dir'),
      true,
    )
  })
}

// 3. Bounded 2048-entry LRU eviction: oldest browse-only entry evicted first,
// active document grants and recently accessed entries preserved.
{
  assert.equal(MAX_CACHED_GRANTS, 2048)
  const prefix = '/workspace/lru-test'
  const activeDoc = `${prefix}/active-doc.docx`
  const touchedBrowse = `${prefix}/browse-0.docx`
  const oldestUntouchedBrowse = `${prefix}/browse-1.docx`
  try {
    registerFileGrant({ path: activeDoc, grantId: 'doc-active' }, 'document')
    for (let i = 0; i < MAX_CACHED_GRANTS - 1; i += 1) {
      registerFileGrant({ path: `${prefix}/browse-${i}.docx`, grantId: `b-${i}` }, 'browse')
    }
    // Cache is now at capacity (2048): 1 document + 2047 browse entries.
    // Refresh browse-0 via getFileGrantId so browse-1 becomes the oldest browse-only entry.
    assert.equal(getFileGrantId(touchedBrowse), 'b-0')

    // Adding one more browse grant (2049th) must evict browse-1, keeping activeDoc and browse-0.
    const extraBrowse = `${prefix}/browse-extra.docx`
    registerFileGrant({ path: extraBrowse, grantId: 'b-extra' }, 'browse')

    assert.equal(getFileGrantId(activeDoc), 'doc-active')
    assert.equal(getFileGrantId(touchedBrowse), 'b-0')
    assert.equal(getFileGrantId(extraBrowse), 'b-extra')
    assert.equal(getFileGrantId(oldestUntouchedBrowse), undefined)
  } finally {
    forgetFileGrant(prefix)
  }
}

// 3b. Pure browse 2049 entries evicts the oldest entry and retains the 2048 newest.
{
  const prefix = '/workspace/lru-browse-only'
  try {
    for (let i = 0; i < MAX_CACHED_GRANTS + 1; i += 1) {
      registerFileGrant({ path: `${prefix}/item-${i}.docx`, grantId: `g-${i}` }, 'browse')
    }
    assert.equal(getFileGrantId(`${prefix}/item-0.docx`), undefined)
    assert.equal(getFileGrantId(`${prefix}/item-1.docx`), 'g-1')
    assert.equal(getFileGrantId(`${prefix}/item-${MAX_CACHED_GRANTS}.docx`), `g-${MAX_CACHED_GRANTS}`)
  } finally {
    forgetFileGrant(prefix)
  }
}

// 3c. Fallback eviction when all entries are active document grants.
{
  const prefix = '/workspace/lru-doc-only'
  try {
    for (let i = 0; i < MAX_CACHED_GRANTS + 1; i += 1) {
      registerFileGrant({ path: `${prefix}/doc-${i}.docx`, grantId: `d-${i}` }, 'document')
    }
    assert.equal(getFileGrantId(`${prefix}/doc-0.docx`), undefined)
    assert.equal(getFileGrantId(`${prefix}/doc-1.docx`), 'd-1')
    assert.equal(getFileGrantId(`${prefix}/doc-${MAX_CACHED_GRANTS}.docx`), `d-${MAX_CACHED_GRANTS}`)
  } finally {
    forgetFileGrant(prefix)
  }
}

// 4. Directory prefix invalidation in forgetFileGrant without touching siblings.
{
  const dir = '/workspace/dir'
  const child = '/workspace/dir/child.docx'
  const nested = '/workspace/dir/sub/deep.docx'
  const sibling = '/workspace/dir2/child.docx'
  try {
    registerFileGrant({ path: dir, grantId: 'g-dir' }, 'browse')
    registerFileGrant({ path: child, grantId: 'g-child' }, 'browse')
    registerFileGrant({ path: nested, grantId: 'g-nested' }, 'document')
    registerFileGrant({ path: sibling, grantId: 'g-sibling' }, 'browse')

    forgetFileGrant('/workspace/dir/')

    assert.equal(getFileGrantId(dir), undefined)
    assert.equal(getFileGrantId(child), undefined)
    assert.equal(getFileGrantId(nested), undefined)
    assert.equal(getFileGrantId(sibling), 'g-sibling')
  } finally {
    forgetFileGrant(dir)
    forgetFileGrant('/workspace/dir2')
  }
}

// 5. Active workspace root directory grant survives browsing > MAX_CACHED_GRANTS children.
{
  const root = '/workspace'
  const totalFiles = MAX_CACHED_GRANTS + 1
  try {
    registerFileGrant({ path: root, grantId: 'g-workspace-root' }, 'browse')
    for (let i = 0; i < totalFiles; i += 1) {
      registerFileGrant({ path: `${root}/file-${i}.txt`, grantId: `g-file-${i}` }, 'browse')
    }

    assert.equal(getFileGrantId(root), 'g-workspace-root')
    assert.equal(getFileGrantId(`${root}/file-0.txt`), undefined)
    assert.equal(getFileGrantId(`${root}/file-1.txt`), undefined)
    assert.equal(getFileGrantId(`${root}/file-${totalFiles - 1}.txt`), `g-file-${totalFiles - 1}`)

    let survivingCount = getFileGrantId(root) !== undefined ? 1 : 0
    for (let i = 0; i < totalFiles; i += 1) {
      if (getFileGrantId(`${root}/file-${i}.txt`) !== undefined) survivingCount += 1
    }
    assert.ok(survivingCount <= MAX_CACHED_GRANTS)
    assert.equal(survivingCount, MAX_CACHED_GRANTS)
  } finally {
    forgetFileGrant(root)
  }
}

// 5b. Browse ancestor directory with a cached descendant is protected over unrelated leaf browse entries.
{
  const ancestor = '/workspace/active-root'
  const activeDoc = `${ancestor}/open.docx`
  const otherDir = '/other-tree'
  try {
    registerFileGrant({ path: ancestor, grantId: 'g-active-root' }, 'browse')
    registerFileGrant({ path: activeDoc, grantId: 'g-open-doc' }, 'document')
    for (let i = 0; i < MAX_CACHED_GRANTS; i += 1) {
      registerFileGrant({ path: `${otherDir}/leaf-${i}.txt`, grantId: `g-leaf-${i}` }, 'browse')
    }
    assert.equal(getFileGrantId(ancestor), 'g-active-root')
    assert.equal(getFileGrantId(activeDoc), 'g-open-doc')
    assert.equal(getFileGrantId(`${otherDir}/leaf-0.txt`), undefined)
    assert.equal(getFileGrantId(`${otherDir}/leaf-${MAX_CACHED_GRANTS - 1}.txt`), `g-leaf-${MAX_CACHED_GRANTS - 1}`)
  } finally {
    forgetFileGrant(ancestor)
    forgetFileGrant(otherDir)
  }
}

// 6. Trailing slash normalization for non-root paths and grant lookup consistency.
{
  assert.equal(normalizePath('/workspace/demo/'), '/workspace/demo')
  assert.equal(normalizePath('C:\\workspace\\'), 'C:/workspace')
  assert.equal(normalizePath('\\\\server\\share\\'), '//server/share')
  assert.equal(normalizePath('/'), '/')
  assert.equal(normalizePath('C:\\'), 'C:/')
  assert.equal(isSamePath('/workspace/demo/', '/workspace/demo'), true)
  assert.equal(isSamePath('\\\\server\\share\\', '//server/share'), true)

  withNavigatorPlatform('Win32', () => {
    assert.equal(isSamePath('C:\\Workspace\\', 'c:/workspace'), true)
    assert.equal(isSamePath('C:\\', 'c:/'), true)
  })

  try {
    registerFileGrant({ path: '/workspace/demo/', grantId: 'g-demo-slash' }, 'browse')
    assert.equal(getFileGrantId('/workspace/demo'), 'g-demo-slash')
    registerFileGrant({ path: '/workspace/demo2', grantId: 'g-demo-noslash' }, 'browse')
    assert.equal(getFileGrantId('/workspace/demo2/'), 'g-demo-noslash')
    registerFileGrant({ path: '\\\\server\\share\\', grantId: 'g-unc-root' }, 'browse')
    assert.equal(getFileGrantId('//server/share'), 'g-unc-root')
  } finally {
    forgetFileGrant('/workspace/demo')
    forgetFileGrant('/workspace/demo2')
    forgetFileGrant('//server/share')
  }
}

// 7. extensionOf and DEBUGGER_EXTENSIONS boundary cases (parity with Rust Path::extension()).
{
  const debuggablePaths = [
    'app.js',
    'App.JSX',
    '/workspace/sub.v2/index.mjs',
    'C:\\workspace\\sub\\mod.CJS',
    '/dir/a.b.ts',
    'src/App.TSX',
    'scripts/main.py',
    'C:\\Users\\dev\\Main.PYW',
  ]
  for (const filePath of debuggablePaths) {
    assert.equal(
      DEBUGGER_EXTENSIONS.has(extensionOf(filePath)),
      true,
      `expected ${filePath} to be debuggable`,
    )
  }

  const nonDebuggablePaths = [
    'foo.mts',
    'foo.cts',
    '/dir/py',
    'py',
    '/tmp/js',
    '/dir.with.dots/ts',
    '.py',
    'a.',
    '',
  ]
  for (const filePath of nonDebuggablePaths) {
    assert.equal(
      DEBUGGER_EXTENSIONS.has(extensionOf(filePath)),
      false,
      `expected ${filePath || '(empty)'} not to be debuggable`,
    )
  }
}

console.log('grants and path regression tests passed')
