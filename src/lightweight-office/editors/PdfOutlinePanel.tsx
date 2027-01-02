import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import { cn } from '@/lib/utils'
import type { PdfOutlineItem } from '../pdf/mupdf-protocol'

interface PdfOutlinePanelProps {
  items: readonly PdfOutlineItem[]
  loading?: boolean
  currentPage: number
  onGoToPage: (pageNumber: number) => void
  onOpenExternalLink?: (url: string) => void
}

function collectDefaultExpandedKeys(
  items: readonly PdfOutlineItem[],
  prefix = '',
  acc: Set<string> = new Set(),
): Set<string> {
  items.forEach((item, index) => {
    const key = prefix ? `${prefix}.${index}` : String(index)
    if (item.children.length > 0 && item.open) {
      acc.add(key)
    }
    if (item.children.length > 0) {
      collectDefaultExpandedKeys(item.children, key, acc)
    }
  })
  return acc
}

export function PdfOutlinePanel({
  items,
  loading = false,
  currentPage,
  onGoToPage,
  onOpenExternalLink,
}: PdfOutlinePanelProps) {
  const { t } = useTranslation()
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => collectDefaultExpandedKeys(items))

  useEffect(() => {
    setExpandedKeys(collectDefaultExpandedKeys(items))
  }, [items])

  const toggleNode = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const renderNodes = (nodes: readonly PdfOutlineItem[], depth: number, prefix: string) => (
    <ul role={depth === 0 ? undefined : 'group'} className="space-y-0.5">
      {nodes.map((item, index) => {
        const key = prefix ? `${prefix}.${index}` : String(index)
        const hasChildren = item.children.length > 0
        const isExpanded = expandedKeys.has(key)
        const isActive = item.pageIndex !== null && item.pageIndex + 1 === currentPage
        const externalUrl = item.pageIndex === null && item.url ? item.url : undefined
        let buttonTitle = item.title
        if (externalUrl) {
          buttonTitle = item.title ? `${item.title} (${externalUrl})` : externalUrl
        }
        const paddingLeft = 6 + Math.min(depth, 6) * 12

        return (
          <li
            key={key}
            role="treeitem"
            aria-expanded={hasChildren ? isExpanded : undefined}
            aria-selected={isActive || undefined}
          >
            <div
              className={cn(
                'group flex items-center gap-0.5 rounded-[4px] pr-1.5 text-xs transition-colors',
                isActive
                  ? 'bg-[#0f6cbd]/12 font-medium text-[#0f6cbd] dark:bg-[#60a5fa]/15 dark:text-[#60a5fa]'
                  : 'text-foreground/85 hover:bg-black/[0.06] dark:hover:bg-white/[0.08]',
              )}
              style={{ paddingLeft }}
            >
              {hasChildren ? (
                <button
                  type="button"
                  data-testid={`pdf-outline-toggle-${key}`}
                  aria-label={isExpanded ? t('pdfViewer.outlineCollapse') : t('pdfViewer.outlineExpand')}
                  className="flex h-6 w-5 shrink-0 items-center justify-center rounded-[3px] text-muted-foreground hover:bg-black/[0.07] hover:text-foreground dark:hover:bg-white/[0.08]"
                  onClick={(event) => {
                    event.stopPropagation()
                    toggleNode(key)
                  }}
                >
                  {isExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                </button>
              ) : (
                <span className="h-6 w-5 shrink-0" aria-hidden="true" />
              )}
              <button
                type="button"
                data-testid={`pdf-outline-item-${key}`}
                data-pdf-outline-page={item.pageIndex !== null ? item.pageIndex + 1 : undefined}
                data-pdf-outline-url={externalUrl}
                title={buttonTitle}
                aria-label={externalUrl ? buttonTitle : undefined}
                className="flex min-w-0 flex-1 items-center justify-between gap-1.5 py-1 text-left outline-none"
                onClick={() => {
                  if (item.pageIndex !== null) {
                    onGoToPage(item.pageIndex + 1)
                  } else if (externalUrl && onOpenExternalLink) {
                    onOpenExternalLink(externalUrl)
                  } else if (hasChildren) {
                    toggleNode(key)
                  }
                }}
              >
                <span className="truncate">{item.title || '—'}</span>
                {item.pageIndex !== null && (
                  <span className="shrink-0 tabular-nums text-[10px] text-muted-foreground">
                    {item.pageIndex + 1}
                  </span>
                )}
                {externalUrl && (
                  <ExternalLink
                    className="h-3 w-3 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                )}
              </button>
            </div>
            {hasChildren && isExpanded && renderNodes(item.children, depth + 1, key)}
          </li>
        )
      })}
    </ul>
  )

  return (
    <div
      data-testid="pdf-outline-panel"
      aria-label={t('pdfViewer.sidebarOutlineTab')}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto p-2"
    >
      {loading ? (
        <div
          data-testid="pdf-outline-loading"
          className="flex flex-1 items-center justify-center px-3 py-6 text-center text-xs text-muted-foreground"
        >
          {t('pdfViewer.outlineLoading')}
        </div>
      ) : items.length === 0 ? (
        <div
          data-testid="pdf-outline-empty"
          className="flex flex-1 items-center justify-center px-3 py-6 text-center text-xs text-muted-foreground"
        >
          {t('pdfViewer.outlineEmpty')}
        </div>
      ) : (
        <div role="tree" aria-label={t('pdfViewer.sidebarOutlineTab')}>
          {renderNodes(items, 0, '')}
        </div>
      )}
    </div>
  )
}
