import { useEffect, useRef, type MutableRefObject } from 'react'
import type { LanguageCode } from '@/lib/i18n'
import { desktopApi } from '@/platform'
import type { FileStatInfo } from '@/types/file'
import { documentBridge } from '../agent/document-bridge'
import { MuPdfClientError, MuPdfWorkerClient } from '../pdf/mupdf-client'
import type { PdfMutationResult, PdfOpenResult, PdfWorkerRequest } from '../pdf/mupdf-protocol'
import { pdfMessage } from '../pdf/pdf-messages'
import { errorMessage, standaloneBuffer } from '../pdf/pdf-viewer-utils'
import { readFileBytes } from '../utils/file-io'

export type PdfWorkerWarning = 'waiting' | 'fatal' | null

interface DocumentView {
  language: LanguageCode
  reset: () => void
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
  const [bytes, stat] = await Promise.all([readFileBytes(filePath), desktopApi.files.stat(filePath)])
  if (!current()) return null
  let result = await client.open(standaloneBuffer(bytes))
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
    const client = new MuPdfWorkerClient(crypto.randomUUID())
    clientRef.current?.dispose()
    clientRef.current = client
    let active = true
    let extractTimer: number | undefined
    const current = () => active && clientRef.current === client
    if (recovery.current.path !== filePath) recovery.current = { path: filePath, attempts: 0 }
    documentBridge.clear()
    latest.current.reset()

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
      extractTimer = window.setTimeout(() => {
        void client.extractText().then(text => {
          if (current()) documentBridge.setPdf(text, filePath)
        }, cause => {
          if (current()) console.warn('[PdfViewer] text extraction failed:', cause)
        })
      }, 750)
    }).catch(cause => {
      if (!current()) return
      console.error('[PdfViewer] load error:', cause)
      const code = cause instanceof MuPdfClientError ? cause.code : undefined
      latest.current.failed(errorMessage(cause), code)
    })

    return () => {
      active = false
      stopLate()
      stopRecovered()
      stopDegraded()
      if (extractTimer !== undefined) window.clearTimeout(extractTimer)
      if (clientRef.current === client) clientRef.current = null
      client.dispose()
      latest.current.release()
      documentBridge.clear()
    }
  }, [clientRef, filePath, reloadToken])
}
