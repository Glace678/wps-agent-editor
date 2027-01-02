import type { AgentAttachment, AgentAttachmentSource } from '@/types/agent'
import { getFileGrantId } from '@/platform/grants'
import { baseName, pathKey } from '@/lib/path'

export const AGENT_ATTACHMENT_MIME = 'application/x-officeagentic-attachments'
export const MAX_AGENT_ATTACHMENTS = 12

function fileNameFromPath(filePath: string): string {
  return baseName(filePath) || filePath
}

export function createAgentAttachment(
  filePath: string,
  source: AgentAttachmentSource,
  providedGrantId?: string,
): AgentAttachment {
  const grantId = providedGrantId || getFileGrantId(filePath)
  if (!grantId) {
    throw new Error('Agent attachments require an opaque file grant')
  }
  return {
    path: filePath,
    grantId,
    name: fileNameFromPath(filePath),
    source,
  }
}

export function dedupeAgentAttachments(
  current: AgentAttachment[],
  incoming: AgentAttachment[],
): AgentAttachment[] {
  const result: AgentAttachment[] = []
  const indexByKey = new Map<string, number>()
  for (const attachment of [...current, ...incoming]) {
    if (!attachment.path || typeof attachment.grantId !== 'string' || !attachment.grantId.trim()) {
      continue
    }
    const key = pathKey(attachment.path)
    const existingIndex = indexByKey.get(key)
    if (existingIndex !== undefined) {
      result[existingIndex] = {
        ...result[existingIndex],
        grantId: attachment.grantId,
      }
      continue
    }
    if (result.length >= MAX_AGENT_ATTACHMENTS) continue
    indexByKey.set(key, result.length)
    result.push(attachment)
  }
  return result
}

export function sanitizeAgentAttachmentPayload(
  attachments: readonly AgentAttachment[],
): AgentAttachment[] {
  const validSources: ReadonlySet<string> = new Set(['browse', 'recent', 'tab', 'picker'])
  const valid: AgentAttachment[] = []
  for (const candidate of attachments) {
    if (
      !candidate
      || typeof candidate.path !== 'string'
      || candidate.path.length === 0
      || typeof candidate.grantId !== 'string'
      || candidate.grantId.trim().length === 0
      || typeof candidate.name !== 'string'
      || !validSources.has(candidate.source)
    ) {
      continue
    }
    valid.push(candidate)
    if (valid.length >= MAX_AGENT_ATTACHMENTS) {
      break
    }
  }
  return valid
}
