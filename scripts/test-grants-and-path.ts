import assert from 'node:assert/strict'
import { isSamePath, normalizePath, pathKey } from '../src/lib/path'
import {
  MAX_CACHED_GRANTS,
  forgetFileGrant,
  getFileGrantId,
  invalidateFileGrant,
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

// 1. Grant clobber regression: browse + document sharing the same grantId must
// keep the browse grant alive after releaseDocumentGrant on tab close.
{
  const path = '/workspace/a.docx'
  try {
    registerFileGrant({ path, grantId: 'g-1' }, 'browse')
    registerFileGrant({ path, grantId: 'g-1' }, 'document')
    releaseDocumentGrant(path)
    assert.equal(getFileGrantId(path), 'g-1')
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
  assert.equal(normalizePath('\\\\server\\share\\'), '//server/share')
  assert.equal(normalizePath('\\\\server\\share'), '//server/share')
  assert.equal(
    pathKey('\\\\server\\share\\file.docx'),
    '//server/share/file.docx',
  )
  assert.equal(
    pathKey('\\\\server\\share\\'),
    pathKey('\\\\server\\share'),
  )

  withNavigatorPlatform('Win32', () => {
    assert.equal(
      pathKey('\\\\SERVER\\Share\\File.docx'),
      '//server/share/file.docx',
    )
    assert.equal(
      isSamePath('\\\\SERVER\\Share\\Dir\\', '//server/share/dir'),
      true,
    )
  })
}

// 3. Trailing-slash equivalence while preserving root paths (/, C:/, //server/share).
{
  assert.equal(normalizePath('/workspace/dir/'), '/workspace/dir')
  assert.equal(normalizePath('/workspace/dir///'), '/workspace/dir')
  assert.equal(pathKey('/workspace/dir/'), pathKey('/workspace/dir'))
  assert.equal(normalizePath('/'), '/')
  assert.equal(pathKey('/'), '/')
  assert.equal(normalizePath('///'), '/')
  assert.equal(normalizePath('C:\\'), 'C:/')
  assert.equal(normalizePath('C:/'), 'C:/')
  assert.equal(normalizePath('C:\\\\'), 'C:/')
  assert.equal(pathKey('C:/'), 'C:/')
  assert.equal(normalizePath('C:\\workspace\\dir\\'), 'C:/workspace/dir')

  withNavigatorPlatform('Win32', () => {
    assert.equal(pathKey('C:\\'), 'c:/')
    assert.equal(pathKey('C:/'), 'c:/')
    assert.equal(pathKey('C:\\Workspace\\Dir\\'), pathKey('c:/workspace/dir'))
  })
}

// 4. Bounded 2048-entry LRU eviction: oldest browse-only entry evicted first,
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

// 4b. Pure browse 2049 entries evicts the oldest entry and retains the 2048 newest.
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

// 4c. Fallback eviction when all entries are active document grants.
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

// 5. Directory prefix invalidation in forgetFileGrant without touching siblings.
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

// 6. access-denied invalidation via invalidateFileGrant.
{
  const path = '/workspace/stale.docx'
  try {
    // Safe no-op on unknown path.
    invalidateFileGrant('/workspace/unknown.docx', 'g-missing')
    invalidateFileGrant('/workspace/unknown.docx')

    registerFileGrant({ path, grantId: 'g-browse-old' }, 'browse')
    registerFileGrant({ path, grantId: 'g-doc-new' }, 'document')

    // Mismatched grantId must not clear newer tokens.
    invalidateFileGrant(path, 'g-unrelated')
    assert.equal(getFileGrantId(path), 'g-doc-new')

    // Matching browse grantId clears only browse, leaving newer document grant intact.
    invalidateFileGrant(path, 'g-browse-old')
    assert.equal(getFileGrantId(path), 'g-doc-new')

    // Matching document grantId clears remaining token and removes the entry.
    invalidateFileGrant(path, 'g-doc-new')
    assert.equal(getFileGrantId(path), undefined)

    // Shared grantId in both browse and document is cleared in one call.
    registerFileGrant({ path, grantId: 'g-shared' }, 'browse')
    registerFileGrant({ path, grantId: 'g-shared' }, 'document')
    invalidateFileGrant(path, 'g-shared')
    assert.equal(getFileGrantId(path), undefined)

    // Omitting grantId clears the entire entry unconditionally.
    registerFileGrant({ path, grantId: 'g-any' }, 'document')
    invalidateFileGrant(path)
    assert.equal(getFileGrantId(path), undefined)
  } finally {
    forgetFileGrant(path)
  }
}

console.log('grants and path regression tests passed')
