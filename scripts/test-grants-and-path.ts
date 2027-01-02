import assert from 'node:assert/strict'
import { isSamePath, normalizePath, pathKey } from '../src/lib/path'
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

// 7. Windows verbatim prefix stripping (`\\?\C:\...` and `\\?\UNC\...`) with
// cross-form equivalence, root-slash preservation, non-drive/POSIX safety, and
// grant ancestor compatibility.
{
  // Verbatim drive paths normalize identically to ordinary drive paths.
  assert.equal(
    normalizePath('\\\\?\\C:\\workspace\\long\\file.docx'),
    'C:/workspace/long/file.docx',
  )
  assert.equal(
    normalizePath('//?/C:/workspace/long/file.docx'),
    'C:/workspace/long/file.docx',
  )
  assert.equal(normalizePath('\\\\?\\C:\\'), 'C:/')
  assert.equal(normalizePath('//?/c:/'), 'c:/')
  assert.equal(normalizePath('\\\\?\\C:'), 'C:')
  assert.equal(
    isSamePath('\\\\?\\C:\\workspace\\file.docx', 'C:\\workspace\\file.docx'),
    true,
  )
  assert.equal(isSamePath('\\\\?\\C:\\', 'C:\\'), true)

  // Verbatim UNC paths normalize identically to ordinary UNC paths.
  assert.equal(
    normalizePath('\\\\?\\UNC\\srv\\share\\dir\\a.docx'),
    '//srv/share/dir/a.docx',
  )
  assert.equal(
    normalizePath('\\\\?\\unc\\SRV\\Share\\'),
    '//SRV/Share',
  )
  assert.equal(
    normalizePath('//?/UNC/srv/share/dir/a.docx'),
    '//srv/share/dir/a.docx',
  )
  assert.equal(
    isSamePath('\\\\?\\UNC\\srv\\share\\dir\\a.docx', '\\\\srv\\share\\dir\\a.docx'),
    true,
  )
  assert.equal(
    isSamePath('\\\\?\\UNC\\srv\\share\\', '\\\\srv\\share'),
    true,
  )

  // Non-drive Windows device namespaces and POSIX `/?/` paths must not be stripped.
  assert.equal(
    normalizePath('\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\doc.docx'),
    '//?/Volume{01234567-89ab-cdef-0123-456789abcdef}/doc.docx',
  )
  assert.equal(normalizePath('/?/foo'), '/?/foo')
  assert.equal(normalizePath('/?/C:/foo'), '/?/C:/foo')
  assert.equal(normalizePath('/?/UNC/srv/share/a.docx'), '/?/UNC/srv/share/a.docx')

  withNavigatorPlatform('Win32', () => {
    assert.equal(
      pathKey('\\\\?\\C:\\Workspace\\File.docx'),
      'c:/workspace/file.docx',
    )
    assert.equal(pathKey('\\\\?\\C:\\'), 'c:/')
    assert.equal(
      isSamePath('\\\\?\\C:\\Workspace\\File.docx', 'c:/workspace/file.docx'),
      true,
    )
    assert.equal(
      pathKey('\\\\?\\UNC\\SRV\\Share\\Dir\\File.docx'),
      '//srv/share/dir/file.docx',
    )
    assert.equal(
      isSamePath('\\\\?\\unc\\SRV\\Share\\Dir\\File.docx', '\\\\srv\\share\\dir\\file.docx'),
      true,
    )

    // Grants registered under ordinary drive/UNC roots match verbatim children
    // and propagate ancestor refresh and invalidation properly.
    const driveRoot = 'C:\\workspace-verbatim'
    const driveDoc = '\\\\?\\C:\\workspace-verbatim\\sub\\long.docx'
    const uncRoot = '\\\\srv\\share'
    const uncDoc = '\\\\?\\UNC\\srv\\share\\sub\\long.docx'
    try {
      registerFileGrant({ path: driveRoot, grantId: 'g-win-drive-root' }, 'browse')
      registerFileGrant({ path: driveDoc, grantId: 'g-win-drive-doc' }, 'document')
      assert.equal(getFileGrantId('C:\\workspace-verbatim\\sub\\long.docx'), 'g-win-drive-doc')
      assert.equal(getFileGrantId('\\\\?\\C:\\workspace-verbatim'), 'g-win-drive-root')

      registerFileGrant({ path: uncRoot, grantId: 'g-win-unc-root' }, 'browse')
      registerFileGrant({ path: uncDoc, grantId: 'g-win-unc-doc' }, 'document')
      assert.equal(getFileGrantId('\\\\srv\\share\\sub\\long.docx'), 'g-win-unc-doc')
      assert.equal(getFileGrantId('\\\\?\\UNC\\srv\\share\\'), 'g-win-unc-root')

      // Ancestor invalidation on ordinary root clears verbatim descendants.
      forgetFileGrant(driveRoot)
      assert.equal(getFileGrantId(driveDoc), undefined)
      forgetFileGrant(uncRoot)
      assert.equal(getFileGrantId(uncDoc), undefined)

      // Drive root (`C:\` / `\\?\C:\`) keeps its root slash so descendant lookup
      // and ancestor invalidation match verbatim children under the drive root.
      registerFileGrant({ path: 'C:\\', grantId: 'g-win-c-root' }, 'browse')
      registerFileGrant({ path: '\\\\?\\C:\\root-child.docx', grantId: 'g-win-c-child' }, 'document')
      assert.equal(getFileGrantId('\\\\?\\C:\\'), 'g-win-c-root')
      assert.equal(getFileGrantId('C:\\root-child.docx'), 'g-win-c-child')
      forgetFileGrant('C:\\')
      assert.equal(getFileGrantId('\\\\?\\C:\\root-child.docx'), undefined)
    } finally {
      forgetFileGrant('C:\\')
      forgetFileGrant(driveRoot)
      forgetFileGrant(uncRoot)
    }
  })
}

console.log('grants and path regression tests passed')
