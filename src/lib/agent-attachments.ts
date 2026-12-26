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

export function writeAgentAttachmentDragData(
  dataTransfer: DataTransfer,
  attachments: AgentAttachment[],
): void {
  if (attachments.length === 0) return
  dataTransfer.effectAllowed = 'copy'
  dataTransfer.setData(AGENT_ATTACHMENT_MIME, JSON.stringify(attachments))
}

export function hasAgentAttachmentDragData(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes(AGENT_ATTACHMENT_MIME)
}

export function readAgentAttachmentDragData(dataTransfer: DataTransfer): AgentAttachment[] {
  const raw = dataTransfer.getData(AGENT_ATTACHMENT_MIME)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is AgentAttachment => {
        if (!item || typeof item !== 'object') return false
        const candidate = item as Partial<AgentAttachment>
        return typeof candidate.path === 'string'
          && typeof candidate.grantId === 'string'
          && candidate.grantId.length > 0
          && typeof candidate.name === 'string'
          && ['browse', 'recent', 'tab', 'picker'].includes(candidate.source || '')
      })
      .slice(0, MAX_AGENT_ATTACHMENTS)
  } catch {
    return []
  }
}
