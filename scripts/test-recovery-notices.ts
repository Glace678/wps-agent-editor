import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  mergeRecoveryNotices,
  RECOVERY_NOTICES_EVENT,
  recoveryNoticeKey,
} from '../src/lib/recovery-notices'
import type { RecoveryNotice } from '../src/types/desktop-api'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 1. Key and deduplication semantics on (resource, action, path).
{
  const first: RecoveryNotice = {
    resource: 'file session',
    action: 'quarantined',
    path: '/tmp/app-data/file-session.json.corrupt.1',
    message: 'Isolated damaged file session: invalid json',
  }
  const duplicateWithDifferentMessage: RecoveryNotice = {
    ...first,
    message: 'Repeated message',
  }
  const distinctPath: RecoveryNotice = {
    ...first,
    path: '/tmp/app-data/file-session.json.corrupt.2',
  }

  assert.equal(recoveryNoticeKey(first), recoveryNoticeKey(duplicateWithDifferentMessage))
  assert.notEqual(recoveryNoticeKey(first), recoveryNoticeKey(distinctPath))

  const mergedInitial = mergeRecoveryNotices([], [first, duplicateWithDifferentMessage])
  assert.equal(mergedInitial.length, 1)
  assert.equal(mergedInitial[0].message, first.message)

  // Merging an already-present notice returns the exact same array reference (no redundant rerender).
  const mergedNoop = mergeRecoveryNotices(mergedInitial, [duplicateWithDifferentMessage])
  assert.equal(mergedNoop, mergedInitial)

  // Merging a distinct notice appends it.
  const mergedNext = mergeRecoveryNotices(mergedInitial, [distinctPath])
  assert.equal(mergedNext.length, 2)
  assert.equal(mergedNext[1].path, distinctPath.path)
}

// 2. Dismissed keys filter prevents re-showing previously dismissed notices while allowing new ones.
{
  const dismissedNotice: RecoveryNotice = {
    resource: 'recent files',
    action: 'restored-backup',
    path: '/tmp/app-data/recent-files.json.corrupt.1',
    message: 'Restored recent files from a validated backup',
  }
  const freshNotice: RecoveryNotice = {
    resource: 'conversations index',
    action: 'rebuilt-index',
    path: '/tmp/app-data/conversations/index.json.corrupt.2',
    message: 'Rebuilt damaged conversation index',
  }

  const dismissed = new Set<string>([recoveryNoticeKey(dismissedNotice)])
  const emptyResult = mergeRecoveryNotices([], [dismissedNotice], dismissed)
  assert.equal(emptyResult.length, 0)

  const withFresh = mergeRecoveryNotices([], [dismissedNotice, freshNotice], dismissed)
  assert.equal(withFresh.length, 1)
  assert.equal(withFresh[0].resource, 'conversations index')
}

// 3. Source guards: App.tsx subscribes before draining, uses RECOVERY_NOTICES_EVENT,
//    and never uses dangerouslySetInnerHTML; Rust uses scoped emit_to with the same event name.
{
  assert.equal(RECOVERY_NOTICES_EVENT, 'app:recovery-notices')

  const appSource = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8')
  const listenIdx = appSource.indexOf('listen(RECOVERY_NOTICES_EVENT')
  const drainIdx = appSource.indexOf('await drainRecoveryNotices()')
  assert.ok(listenIdx > 0, 'App.tsx must listen for RECOVERY_NOTICES_EVENT')
  assert.ok(drainIdx > listenIdx, 'App.tsx must subscribe to RECOVERY_NOTICES_EVENT before initial drain')
  assert.equal(
    appSource.includes('dangerouslySetInnerHTML'),
    false,
    'App.tsx must render recovery notice fields as plain text nodes',
  )

  const appRs = fs.readFileSync(path.join(root, 'src-tauri/src/commands/app.rs'), 'utf8')
  const stateRs = fs.readFileSync(path.join(root, 'src-tauri/src/state.rs'), 'utf8')
  assert.ok(
    appRs.includes('pub(crate) const RECOVERY_NOTICES_EVENT: &str = "app:recovery-notices";'),
    'commands/app.rs must define RECOVERY_NOTICES_EVENT = "app:recovery-notices"',
  )
  assert.ok(
    appRs.includes('window.emit_to(window.label(), RECOVERY_NOTICES_EVENT, ())'),
    'commands/app.rs must emit RECOVERY_NOTICES_EVENT using scoped emit_to',
  )
  assert.ok(
    stateRs.includes('crate::commands::app::emit_recovery_notices(&app_handle)'),
    'state.rs must notify via commands::app::emit_recovery_notices',
  )
  assert.equal(
    stateRs.includes('.emit('),
    false,
    'state.rs must not use unscoped .emit(',
  )
}
