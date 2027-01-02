import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import { cn } from '@/lib/utils'
import type { PdfOutlineItem } from '../pdf/mupdf-protocol'

interface PdfOutlinePanelProps {
  items: readonly PdfOutlineItem[]
  loading?: boolean
  currentPage: number
  onGoToPage: (pageNumber: number) => void
}

interface VisibleOutlineNode {
  key: string
  parentKey: string | null
  hasChildren: boolean
  isExpanded: boolean
  item: PdfOutlineItem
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

function collectVisibleNodes(
  nodes: readonly PdfOutlineItem[],
  expandedKeys: ReadonlySet<string>,
  parentKey: string | null = null,
  prefix = '',
  acc: VisibleOutlineNode[] = [],
): VisibleOutlineNode[] {
  nodes.forEach((item, index) => {
    const key = prefix ? `${prefix}.${index}` : String(index)
    const hasChildren = item.children.length > 0
    const isExpanded = hasChildren && expandedKeys.has(key)
    acc.push({ key, parentKey, hasChildren, isExpanded, item })
    if (isExpanded) {
      collectVisibleNodes(item.children, expandedKeys, key, key, acc)
    }
  })
  return acc
}

function findNearestVisibleAncestor(key: string, visibleKeys: ReadonlySet<string>): string | null {
  const parts = key.split('.')
  while (parts.length > 1) {
    parts.pop()
    const ancestorKey = parts.join('.')
    if (visibleKeys.has(ancestorKey)) {
      return ancestorKey
    }
  }
  return null
}

export function PdfOutlinePanel({
  items,
  loading = false,
  currentPage,
  onGoToPage,
}: PdfOutlinePanelProps) {
  const { t } = useTranslation()
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => collectDefaultExpandedKeys(items))
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const itemRefs = useRef<Map<string, HTMLLIElement>>(new Map())

  useEffect(() => {
    setExpandedKeys(collectDefaultExpandedKeys(items))
  }, [items])

  const visibleNodes = useMemo(
    () => collectVisibleNodes(items, expandedKeys),
    [items, expandedKeys],
  )

  const visibleKeySet = useMemo(
    () => new Set(visibleNodes.map((node) => node.key)),
    [visibleNodes],
  )

  const effectiveFocusedKey = useMemo(() => {
    if (visibleNodes.length === 0) {
      return null
    }
    if (focusedKey !== null && visibleKeySet.has(focusedKey)) {
      return focusedKey
    }
    if (focusedKey !== null) {
      const ancestor = findNearestVisibleAncestor(focusedKey, visibleKeySet)
      if (ancestor !== null) {
        return ancestor
      }
    }
    return visibleNodes[0]?.key ?? null
  }, [focusedKey, visibleKeySet, visibleNodes])

  useEffect(() => {
    if (effectiveFocusedKey !== focusedKey) {
      setFocusedKey(effectiveFocusedKey)
    }
  }, [effectiveFocusedKey, focusedKey])

  const focusNode = useCallback((key: string) => {
    setFocusedKey(key)
    itemRefs.current.get(key)?.focus()
  }, [])

  const toggleNode = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }, [])

  const setNodeExpanded = useCallback((key: string, expanded: boolean) => {
    setExpandedKeys((prev) => {
      if (prev.has(key) === expanded) {
        return prev
      }
      const next = new Set(prev)
      if (expanded) {
        next.add(key)
      } else {
        next.delete(key)
      }
      return next
    })
  }, [])

  const handleTreeItemKeyDown = useCallback((event: ReactKeyboardEvent<HTMLLIElement>, key: string) => {
    if (event.currentTarget !== event.target) {
      return
    }
    if (event.altKey || event.ctrlKey || event.metaKey) {
      return
    }

    const currentIndex = visibleNodes.findIndex((node) => node.key === key)
    if (currentIndex < 0) {
      return
    }
    const currentNode = visibleNodes[currentIndex]
    if (!currentNode) {
      return
    }

    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault()
        event.stopPropagation()
        const nextNode = visibleNodes[currentIndex + 1]
        if (nextNode) {
          focusNode(nextNode.key)
        }
        return
      }
      case 'ArrowUp': {
        event.preventDefault()
        event.stopPropagation()
        const prevNode = visibleNodes[currentIndex - 1]
        if (prevNode) {
          focusNode(prevNode.key)
        }
        return
      }
      case 'ArrowRight': {
        event.preventDefault()
        event.stopPropagation()
        if (currentNode.hasChildren && !currentNode.isExpanded) {
          setNodeExpanded(key, true)
        } else if (currentNode.hasChildren && currentNode.isExpanded) {
          const firstChild = visibleNodes[currentIndex + 1]
          if (firstChild && firstChild.parentKey === key) {
            focusNode(firstChild.key)
          }
        }
        return
      }
      case 'ArrowLeft': {
        event.preventDefault()
        event.stopPropagation()
        if (currentNode.hasChildren && currentNode.isExpanded) {
          setNodeExpanded(key, false)
        } else if (currentNode.parentKey !== null) {
          focusNode(currentNode.parentKey)
        }
        return
      }
      case 'Home': {
        event.preventDefault()
        event.stopPropagation()
        const firstNode = visibleNodes[0]
        if (firstNode) {
          focusNode(firstNode.key)
        }
        return
      }
      case 'End': {
        event.preventDefault()
        event.stopPropagation()
        const lastNode = visibleNodes[visibleNodes.length - 1]
        if (lastNode) {
          focusNode(lastNode.key)
        }
        return
      }
      case 'Enter':
      case ' ': {
        event.preventDefault()
        event.stopPropagation()
        if (currentNode.item.pageIndex !== null) {
          onGoToPage(currentNode.item.pageIndex + 1)
        } else if (currentNode.hasChildren) {
          toggleNode(key)
        }
        return
      }
      default:
        return
    }
  }, [focusNode, onGoToPage, setNodeExpanded, toggleNode, visibleNodes])

  const renderNodes = (nodes: readonly PdfOutlineItem[], depth: number, prefix: string) => (
    <ul
      role={depth === 0 ? 'tree' : 'group'}
      aria-label={depth === 0 ? t('pdfViewer.sidebarOutlineTab') : undefined}
      className="space-y-0.5"
    >
      {nodes.map((item, index) => {
        const key = prefix ? `${prefix}.${index}` : String(index)
        const hasChildren = item.children.length > 0
        const isExpanded = expandedKeys.has(key)
        const isActive = item.pageIndex !== null && item.pageIndex + 1 === currentPage
        const isFocused = effectiveFocusedKey === key
        const paddingLeft = 6 + Math.min(depth, 6) * 12

        return (
          <li
            key={key}
            ref={(el) => {
              if (el) {
                itemRefs.current.set(key, el)
              } else {
                itemRefs.current.delete(key)
              }
            }}
            role="treeitem"
            tabIndex={isFocused ? 0 : -1}
            aria-level={depth + 1}
            aria-setsize={nodes.length}
            aria-posinset={index + 1}
            aria-expanded={hasChildren ? isExpanded : undefined}
            aria-selected={isActive}
            className="rounded-[4px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            onFocus={(event) => {
              if (event.target === event.currentTarget) {
                setFocusedKey(key)
              }
            }}
            onKeyDown={(event) => handleTreeItemKeyDown(event, key)}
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
                <span
                  aria-hidden="true"
                  data-testid={`pdf-outline-toggle-${key}`}
                  className="flex h-6 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[3px] text-muted-foreground hover:bg-black/[0.07] hover:text-foreground dark:hover:bg-white/[0.08]"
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
                </span>
              ) : (
                <span className="h-6 w-5 shrink-0" aria-hidden="true" />
              )}
              <div
                data-testid={`pdf-outline-item-${key}`}
                data-pdf-outline-page={item.pageIndex !== null ? item.pageIndex + 1 : undefined}
                title={item.title}
                className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-1.5 py-1 text-left"
                onClick={(event) => {
                  event.stopPropagation()
                  focusNode(key)
                  if (item.pageIndex !== null) {
                    onGoToPage(item.pageIndex + 1)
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
              </div>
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
        renderNodes(items, 0, '')
      )}
    </div>
  )
}
