import { desktopApi } from '@/platform'
import { errorMessage } from '@/platform/app-error'
import { subscribeDesktopEvent } from '@/lib/desktop-events'
import { useEffect } from 'react'
import { useEditorStore } from '@/stores/editor.store'
import { isSamePath } from '@/lib/path'
import { documentBridge } from './document-bridge'

export function useAgentBridge() {
  useEffect(() => {
    const unsubscribeCommand = subscribeDesktopEvent<{
      requestId: string
      command: Parameters<typeof documentBridge.execute>[0]
    }>('lw:agent-command', async (payload) => {
      const { requestId, command } = payload
      let result: unknown
      try {
        result = await documentBridge.execute(command, (target) => {
          const selected = useEditorStore.getState().currentFile
          return Boolean(selected && isSamePath(selected, target))
        })
      } catch (error) {
        result = { success: false, error: errorMessage(error) }
      }
      // A request already received still needs its reply if this effect was
      // replaced during execution; a closing window may reject IPC harmlessly.
      try {
        await desktopApi.agents.sendDocumentResult(requestId, result)
      } catch (error) {
        console.warn('[AgentBridge] Failed to send document result for', requestId, error)
      }
    })
    const unsubscribeCancel = subscribeDesktopEvent<{
      runId?: string
      operationId?: string
    }>('lw:agent-cancel', (payload) => {
      const { runId, operationId } = payload
      if (operationId) {
        documentBridge.cancelOperation(operationId)
        return
      }
      if (runId) documentBridge.cancelRun(runId)
    })
    const unsubscribeEvents = documentBridge.subscribeDocumentEvents((event) => {
      if (!event.runId) return
      void desktopApi.agents.sendDocumentEvent(event).catch((error: unknown) => {
        console.warn('[AgentBridge] Failed to forward document event:', error)
      })
    })
    return () => {
      unsubscribeCommand?.()
      unsubscribeCancel?.()
      unsubscribeEvents()
    }
  }, [])
}
