import { MuPdfClientError } from '../pdf/mupdf-client'
import type { PdfTextLayer } from '../pdf/mupdf-protocol'

export interface TextLayerRefreshClient {
  cancelTextLayers?: (options?: { pages?: number[]; keepPages?: number[] }) => void
  invalidateTextLayer: (pageIndex: number) => void
  invalidateAllTextLayers: () => void
  loadTextLayer: (pageIndex: number, priority?: 'high' | 'low') => Promise<PdfTextLayer>
}

export interface TextLayerRefreshState<TClient extends TextLayerRefreshClient = TextLayerRefreshClient> {
  getActiveClient: () => TClient | null
  getPageCount: () => number
  getRenderTargets: () => ReadonlySet<number>
  textLayers: Map<number, PdfTextLayer>
  requestSeqByPage: Map<number, number>
  getStructureVersion: () => number
  bumpStructureVersion: () => number
  upsertTextLayer: (pageIndex: number, layer: PdfTextLayer) => void
  onTextLayerUpdated: () => void
  onError?: (pageIndex: number, cause: unknown) => void
}

export interface TextLayerCommitCheck<TClient extends TextLayerRefreshClient = TextLayerRefreshClient> {
  client: TClient
  pageIndex: number
  requestSeq: number
  requestStructureVersion: number
}

export function canCommitTextLayerResponse<TClient extends TextLayerRefreshClient>(
  state: Pick<
    TextLayerRefreshState<TClient>,
    'getActiveClient' | 'getPageCount' | 'getRenderTargets' | 'requestSeqByPage' | 'getStructureVersion'
  >,
  check: TextLayerCommitCheck<TClient>,
): boolean {
  if (state.getActiveClient() !== check.client) return false
  if (state.getStructureVersion() !== check.requestStructureVersion) return false
  if ((state.requestSeqByPage.get(check.pageIndex) ?? 0) !== check.requestSeq) return false
  if (check.pageIndex < 0 || check.pageIndex >= state.getPageCount()) return false
  if (!state.getRenderTargets().has(check.pageIndex)) return false
  return true
}

export function invalidateAndRefreshPdfTextLayer<TClient extends TextLayerRefreshClient>(
  state: TextLayerRefreshState<TClient>,
  client: TClient,
  pageIndex: number,
  priority?: 'high' | 'low',
): Promise<boolean> {
  const nextSeq = (state.requestSeqByPage.get(pageIndex) ?? 0) + 1
  state.requestSeqByPage.set(pageIndex, nextSeq)
  const requestStructureVersion = state.getStructureVersion()
  const removed = state.textLayers.delete(pageIndex)
  client.cancelTextLayers?.({ pages: [pageIndex] })
  client.invalidateTextLayer(pageIndex)
  if (
    pageIndex < 0
    || pageIndex >= state.getPageCount()
    || !state.getRenderTargets().has(pageIndex)
  ) {
    if (removed) state.onTextLayerUpdated()
    return Promise.resolve(false)
  }
  return client.loadTextLayer(pageIndex, priority)
    .then((layer) => {
      if (!canCommitTextLayerResponse(state, {
        client,
        pageIndex,
        requestSeq: nextSeq,
        requestStructureVersion,
      })) {
        return false
      }
      state.upsertTextLayer(pageIndex, layer)
      state.onTextLayerUpdated()
      return true
    })
    .catch((cause) => {
      if (cause instanceof MuPdfClientError && cause.code === 'text-layer-cancelled') return false
      if (
        state.getActiveClient() === client
        && state.getStructureVersion() === requestStructureVersion
        && (state.requestSeqByPage.get(pageIndex) ?? 0) === nextSeq
      ) {
        state.onError?.(pageIndex, cause)
      }
      return false
    })
}

export function invalidateTextLayersForStructureChange<TClient extends TextLayerRefreshClient>(
  state: Pick<
    TextLayerRefreshState<TClient>,
    'textLayers' | 'requestSeqByPage' | 'bumpStructureVersion'
  >,
  client: TClient,
): number {
  const nextStructureVersion = state.bumpStructureVersion()
  state.requestSeqByPage.clear()
  state.textLayers.clear()
  client.cancelTextLayers?.()
  client.invalidateAllTextLayers()
  return nextStructureVersion
}
