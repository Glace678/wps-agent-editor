import assert from 'node:assert/strict'
import {
  MAX_AGENT_ATTACHMENTS,
  dedupeAgentAttachments,
} from '@/lib/agent-attachments'
import { useAgentStore } from '@/stores/agent.store'
import type { AgentAttachment, AgentAttachmentSource } from '@/types/agent'

function makeAttachment(
  path: string,
  grantId: string,
  source: AgentAttachmentSource = 'picker',
): AgentAttachment {
  return {
    path,
    grantId,
    name: path.split(/[/\\]/).filter(Boolean).pop() ?? path,
    source,
  }
}

function withPlatform(platform: string, run: () => void): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    value: { platform },
    configurable: true,
  })
  try {
    run()
  } finally {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous)
    else delete (globalThis as { navigator?: unknown }).navigator
  }
}

function testWindowsCaseAndSeparatorGrantRefresh(): void {
  withPlatform('Win32', () => {
    const first = makeAttachment('C:\\Docs\\Report.docx', 'grant-expired-1', 'browse')
    const second = makeAttachment('C:\\Docs\\Budget.xlsx', 'grant-other-1', 'recent')
    const incoming = makeAttachment('c:/docs/report.docx', 'grant-fresh-2', 'picker')

    const deduped = dedupeAgentAttachments([first, second], [incoming])
    assert.equal(deduped.length, 2)
    // Order and original metadata stay intact while grantId is refreshed in place.
    assert.equal(deduped[0].path, 'C:\\Docs\\Report.docx')
    assert.equal(deduped[0].grantId, 'grant-fresh-2')
    assert.equal(deduped[1].path, 'C:\\Docs\\Budget.xlsx')
    assert.equal(deduped[1].grantId, 'grant-other-1')
    // Original object is not mutated in place.
    assert.equal(first.grantId, 'grant-expired-1')
  })
}

function testDarwinSeparatorGrantRefreshAndCaseSensitivity(): void {
  withPlatform('MacIntel', () => {
    const existing = makeAttachment('/workspace/Docs/Report.docx', 'grant-expired-1')
    const separatorVariant = makeAttachment('/workspace//Docs\\Report.docx', 'grant-fresh-2')
    const refreshed = dedupeAgentAttachments([existing], [separatorVariant])
    assert.equal(refreshed.length, 1)
    assert.equal(refreshed[0].path, '/workspace/Docs/Report.docx')
    assert.equal(refreshed[0].grantId, 'grant-fresh-2')

    // macOS volumes can be case-sensitive; distinct case stays separate per pathKey().
    const caseVariant = makeAttachment('/workspace/Docs/report.docx', 'grant-case-3')
    const distinct = dedupeAgentAttachments([existing], [caseVariant])
    assert.equal(distinct.length, 2)
    assert.equal(distinct[0].grantId, 'grant-expired-1')
    assert.equal(distinct[1].grantId, 'grant-case-3')
  })
}

function testRefreshWorksAtMaxAttachmentsCapacity(): void {
  withPlatform('Win32', () => {
    const full = Array.from({ length: MAX_AGENT_ATTACHMENTS }, (_, index) => (
      makeAttachment(`C:\\Docs\\File${index}.docx`, `grant-old-${index}`)
    ))
    const brandNew = makeAttachment('C:\\Docs\\Overflow.docx', 'grant-overflow')
    const refreshedExisting = makeAttachment('c:/docs/file3.docx', 'grant-fresh-3')

    const result = dedupeAgentAttachments(full, [brandNew, refreshedExisting])
    assert.equal(result.length, MAX_AGENT_ATTACHMENTS)
    assert.equal(result[3].path, 'C:\\Docs\\File3.docx')
    assert.equal(result[3].grantId, 'grant-fresh-3')
    assert.equal(result.some((item) => item.path === brandNew.path), false)
  })
}

function testIgnoresEmptyPathOrMissingGrantId(): void {
  withPlatform('Win32', () => {
    const valid = makeAttachment('C:\\Docs\\Report.docx', 'grant-valid-1')
    const emptyPath = makeAttachment('', 'grant-fresh-2')
    const emptyGrant = makeAttachment('c:/docs/report.docx', '')
    const blankGrant = makeAttachment('c:/docs/report.docx', '   ')
    const missingGrant = {
      ...makeAttachment('c:/docs/report.docx', 'placeholder'),
      grantId: undefined as unknown as string,
    }

    const result = dedupeAgentAttachments(
      [valid],
      [emptyPath, emptyGrant, blankGrant, missingGrant],
    )
    assert.equal(result.length, 1)
    assert.equal(result[0].path, 'C:\\Docs\\Report.docx')
    assert.equal(result[0].grantId, 'grant-valid-1')
  })
}

function testRemoveDraftAttachmentNormalizedVariants(): void {
  const agentId = 'test-attachment-agent'
  const store = useAgentStore.getState()
  store.clearDraftAttachments(agentId)

  withPlatform('Win32', () => {
    store.addDraftAttachments(agentId, [
      makeAttachment('C:\\Docs\\Report.docx', 'grant-expired-1'),
      makeAttachment('C:\\Docs\\Keep.xlsx', 'grant-keep-1'),
    ])
    store.addDraftAttachments(agentId, [
      makeAttachment('c:/docs/report.docx', 'grant-fresh-2'),
    ])
    const afterRefresh = useAgentStore.getState().attachmentDrafts[agentId]
    assert.equal(afterRefresh.length, 2)
    assert.equal(afterRefresh[0].grantId, 'grant-fresh-2')

    store.removeDraftAttachment(agentId, 'c:/docs//report.docx')
    const afterRemove = useAgentStore.getState().attachmentDrafts[agentId]
    assert.equal(afterRemove.length, 1)
    assert.equal(afterRemove[0].path, 'C:\\Docs\\Keep.xlsx')
  })

  store.clearDraftAttachments(agentId)

  withPlatform('MacIntel', () => {
    store.addDraftAttachments(agentId, [
      makeAttachment('/workspace/Docs/Report.docx', 'grant-mac-1'),
      makeAttachment('/workspace/Docs/Keep.xlsx', 'grant-mac-2'),
    ])
    store.removeDraftAttachment(agentId, '/workspace//Docs\\Report.docx')
    const afterRemove = useAgentStore.getState().attachmentDrafts[agentId]
    assert.equal(afterRemove.length, 1)
    assert.equal(afterRemove[0].path, '/workspace/Docs/Keep.xlsx')
  })

  store.clearDraftAttachments(agentId)
}

testWindowsCaseAndSeparatorGrantRefresh()
testDarwinSeparatorGrantRefreshAndCaseSensitivity()
testRefreshWorksAtMaxAttachmentsCapacity()
testIgnoresEmptyPathOrMissingGrantId()
testRemoveDraftAttachmentNormalizedVariants()
console.log('Agent attachment grant refresh and normalized removal passed')
