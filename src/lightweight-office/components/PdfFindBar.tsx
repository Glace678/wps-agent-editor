import type { RefObject } from 'react'
import { ChevronDown, ChevronUp, Loader2, Search, X } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import { cn } from '@/lib/utils'
import { isImeComposing } from '@/lib/ime'
import { pdfMessage } from '../pdf/pdf-messages'

interface PdfFindBarProps {
  query: string
  searching: boolean
  activeIndex: number
  totalMatches: number
  truncated: boolean
  hasSelectableText: boolean
  inputRef: RefObject<HTMLInputElement>
  onQueryChange: (value: string) => void
  onPrevMatch: () => void
  onNextMatch: () => void
  onClose: () => void
}

function formatFindCounter(
  hasQuery: boolean,
  hasMatches: boolean,
  activeIndex: number,
  totalMatches: number,
  truncated: boolean,
): string {
  if (!hasQuery) {
    return ''
  }
  if (!hasMatches) {
    return '0 / 0'
  }
  return `${activeIndex + 1} / ${totalMatches}${truncated ? '+' : ''}`
}

export function PdfFindBar({
  query,
  searching,
  activeIndex,
  totalMatches,
  truncated,
  hasSelectableText,
  inputRef,
  onQueryChange,
  onPrevMatch,
  onNextMatch,
  onClose,
}: PdfFindBarProps) {
  const { t, language } = useTranslation()
  const hasQuery = query.trim().length > 0
  const hasMatches = totalMatches > 0
  const showNoTextNotice = hasQuery && !searching && !hasSelectableText && !hasMatches
  const counterText = formatFindCounter(hasQuery, hasMatches, activeIndex, totalMatches, truncated)

  return (
    <div
      data-testid="pdf-find-bar"
      role="search"
      aria-label={t('pdfViewer.toolbarFind')}
      className="pointer-events-auto absolute right-5 top-2 z-30 flex max-w-[min(360px,calc(100%-2rem))] flex-col gap-1 rounded-lg border border-black/15 bg-background/95 p-1.5 shadow-lg backdrop-blur-sm dark:border-white/15"
      onKeyDown={(event) => {
        if (isImeComposing(event)) {
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="flex items-center gap-1">
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            placeholder={t('pdfViewer.findPlaceholder')}
            aria-label={t('pdfViewer.findPlaceholder')}
            data-testid="pdf-find-input"
            className="h-7 w-44 min-w-0 flex-1 rounded-[4px] border border-black/15 bg-transparent pl-7 pr-2 text-[12px] text-foreground outline-none placeholder:text-muted-foreground/70 focus:border-[#4f93e7] focus:ring-1 focus:ring-[#4f93e7] dark:border-white/20"
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) {
                return
              }
              if (event.key === 'Enter') {
                event.preventDefault()
                event.stopPropagation()
                if (event.shiftKey) {
                  onPrevMatch()
                } else {
                  onNextMatch()
                }
              }
            }}
          />
        </div>

        <span
          data-testid="pdf-find-count"
          className={cn(
            'min-w-[3.25rem] shrink-0 text-center text-[11px] tabular-nums text-muted-foreground',
            hasQuery && !searching && !hasMatches && 'text-destructive/80',
          )}
          aria-live="polite"
        >
          {searching ? (
            <Loader2 className="mx-auto h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            counterText
          )}
        </span>

        <button
          type="button"
          data-testid="pdf-find-prev"
          title={`${t('pdfViewer.findPrev')} (Shift+Enter)`}
          aria-label={t('pdfViewer.findPrev')}
          disabled={!hasMatches}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] text-foreground/80 outline-none hover:bg-black/[0.07] focus-visible:ring-2 focus-visible:ring-[#4f93e7] disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent dark:hover:bg-white/[0.08]"
          onClick={onPrevMatch}
        >
          <ChevronUp className="h-4 w-4" />
        </button>

        <button
          type="button"
          data-testid="pdf-find-next"
          title={`${t('pdfViewer.findNext')} (Enter)`}
          aria-label={t('pdfViewer.findNext')}
          disabled={!hasMatches}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] text-foreground/80 outline-none hover:bg-black/[0.07] focus-visible:ring-2 focus-visible:ring-[#4f93e7] disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent dark:hover:bg-white/[0.08]"
          onClick={onNextMatch}
        >
          <ChevronDown className="h-4 w-4" />
        </button>

        <button
          type="button"
          data-testid="pdf-find-close"
          title={`${t('pdfViewer.findClose')} (Esc)`}
          aria-label={t('pdfViewer.findClose')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] text-foreground/80 outline-none hover:bg-black/[0.07] focus-visible:ring-2 focus-visible:ring-[#4f93e7] dark:hover:bg-white/[0.08]"
          onClick={onClose}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {showNoTextNotice && (
        <p
          data-testid="pdf-find-no-text-notice"
          role="status"
          className="rounded bg-amber-50 px-2 py-1 text-[11px] leading-snug text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
        >
          {pdfMessage(language, 'noSearchableText')}
        </p>
      )}
    </div>
  )
}
