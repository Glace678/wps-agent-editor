
const MAX_PAGE_CSS_WIDTH = 896

export const CONTAINER_H_PADDING = 32

export const PAGE_GAP = 16

export function basePageWidth(clientWidth: number): number {
  return Math.max(64, Math.min(MAX_PAGE_CSS_WIDTH, clientWidth - CONTAINER_H_PADDING))
}
