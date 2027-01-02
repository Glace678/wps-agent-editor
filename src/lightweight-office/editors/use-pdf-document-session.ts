import { useEffect, useRef, type MutableRefObject } from 'react'
import type { LanguageCode } from '@/lib/i18n'
import { desktopApi } from '@/platform'
import { errorMessage } from '@/platform/app-error'
import type { FileStatInfo } from '@/types/file'
import { documentBridge } from '../agent/document-bridge'
import { MuPdfClientError, MuPdfWorkerClient } from '../pdf/mupdf-client'
import type { PdfMutationResult, PdfOpenResult, PdfWorkerRequest } from '../pdf/mupdf-protocol'
import { pdfMessage } from '../pdf/pdf-messages'
import { standaloneBuffer } from '../pdf/pdf-viewer-utils'
import { readFileBytes } from '../utils/file-io'

export type PdfWorkerWarning = 'waiting' | 'fatal' | null

interface DocumentView {
  language: LanguageCode
  saveView?: (filePath: string) => void
  reset: (filePath: string) => void
  release: () => void
  ready: (result: PdfOpenResult, stat: FileStatInfo) => void
  failed: (message: string, code?: string) => void
  hasEdits: () => boolean
  warning: (state: PdfWorkerWarning) => void
  reconcile: (result: PdfMutationResult, type: PdfWorkerRequest['type']) => void
  retry: () => void
}

async function readPdf(
  filePath: string, client: MuPdfWorkerClient, current: () => boolean, language: () => LanguageCode,
) {
  let [bytes, stat]: [Uint8Array | null, FileStatInfo] = await Promise.all([
    readFileBytes(filePath, { clone: true }),
    desktopApi.files.stat(filePath),
  ])
  if (!current() || !bytes) {
    bytes = null
    return null
  }
  const openBuffer = standaloneBuffer(bytes, { allowTransfer: true })
  // Drop local Uint8Array reference before transferring to the worker and
  // before any synchronous password prompt loop.
  bytes = null
  let result = await client.open(openBuffer)
  let retry = false
  while (current() && result.needsPassword) {
    const password = window.prompt(pdfMessage(language(), retry ? 'passwordRetry' : 'encryptedPrompt'))
    if (password == null) throw new MuPdfClientError('password-cancelled', pdfMessage(language(), 'passwordCancelled'))
    const response = await client.authenticate(password)
    if (response.authenticated && response.document) result = response.document
    else retry = true
  }
  return current() ? { result, stat } : null
}

/** One worker owns one open journal. Changing the file or explicitly reloading releases exactly that worker. */
export function usePdfDocumentSession(
  filePath: string, reloadToken: number, clientRef: MutableRefObject<MuPdfWorkerClient | null>, view: DocumentView,
) {
  const latest = useRef(view)
  latest.current = view
  const recovery = useRef({ path: filePath, attempts: 0 })
  useEffect(() => {
    // Release any prior healthy worker back to the warm standby slot BEFORE
    // acquiring so tab switches and Ctrl+S reloads immediately reuse warm WASM.
    if (clientRef.current) {
      clientRef.current.cancelRenders?.()
      clientRef.current.cancelTextLayers?.()
      clientRef.current.cancelPageLinks?.()
      clientRef.current.cancelStampPreviews?.()
      clientRef.current.cancelSearch?.()
      clientRef.current.dispose()
    }
    const client = MuPdfWorkerClient.acquire(crypto.randomUUID())
    clientRef.current = client
    let active = true
    const current = () => active && clientRef.current === client
    if (recovery.current.path !== filePath) recovery.current = { path: filePath, attempts: 0 }
    documentBridge.clear()
    latest.current.reset(filePath)

    const stopLate = client.onLateMutation(({ result, type }) => {
      if (!current()) return
      latest.current.reconcile(result, type)
    })
    const stopRecovered = client.onRecovered(() => {
      if (current()) latest.current.warning(null)
    })
    const stopDegraded = client.onDegraded((fatal) => {
      if (!current()) return
      const view = latest.current
      if (view.hasEdits()) {
        view.warning(fatal ? 'fatal' : 'waiting')
        return
      }
      if (recovery.current.attempts >= 1) {
        view.failed(pdfMessage(view.language, 'workerDegraded'), 'worker-degraded')
        return
      }
      recovery.current.attempts++
      view.retry()
    })

    void readPdf(filePath, client, current, () => latest.current.language).then(opened => {
      if (!opened || !current()) return
      latest.current.ready(opened.result, opened.stat)
    }).catch(cause => {
      if (!current()) return
      console.error('[PdfViewer] load error:', cause)
      const code = cause instanceof MuPdfClientError ? cause.code : undefined
      latest.current.failed(errorMessage(cause), code)
    })

    return () => {
      active = false
      latest.current.saveView?.(filePath)
      stopLate()
      stopRecovered()
      stopDegraded()
      if (clientRef.current === client) clientRef.current = null
      client.cancelRenders?.()
      client.cancelTextLayers?.()
      client.cancelPageLinks?.()
      client.cancelStampPreviews?.()
      client.cancelSearch?.()
      client.dispose()
      latest.current.release()
      documentBridge.clear()
    }
  }, [clientRef, filePath, reloadToken])
}
