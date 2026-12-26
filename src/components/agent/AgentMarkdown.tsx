import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'

const MARKDOWN_SYNTAX_HINT = /[`*#]|^\s*(?:[-*]|\d+\.)\s/m

export type MarkdownBlockModel =
  | { kind: 'code'; language: string; code: string; raw: string }
  | { kind: 'heading'; level: 1 | 2 | 3; text: string; raw: string }
  | { kind: 'ul'; items: string[]; raw: string }
  | { kind: 'ol'; items: string[]; start: number; raw: string }
  | { kind: 'paragraph'; text: string; raw: string }

export interface MarkdownParseCache {
  normalized: string
  blocks: MarkdownBlockModel[]
  safePrefixCount: number
  tailStartOffset: number
  hasUnclosedCodeFence: boolean
}

interface ParsedSliceResult {
  blocks: MarkdownBlockModel[]
  lastBlockStart: number
  prevBlockStart: number
  lastBlockSeparatedByBlankLine: boolean
  hasUnclosedCodeFence: boolean
}

function normalizeMarkdownSource(source: string): string {
  return source.includes('\r') ? source.replace(/\r\n?/g, '\n') : source
}

function parseMarkdownSlice(slice: string, baseOffset: number): ParsedSliceResult {
  const lines = slice.split('\n')
  const blocks: MarkdownBlockModel[] = []
  let index = 0
  let offset = 0
  let prevBlockStart = baseOffset
  let lastBlockStart = baseOffset
  let sawBlankSinceLastBlock = false
  let lastBlockSeparatedByBlankLine = false
  let hasUnclosedCodeFence = false

  const advanceLine = () => {
    offset += lines[index].length + 1
    index += 1
  }

  const recordBlockStart = (blockOffset: number) => {
    if (blocks.length > 0) {
      prevBlockStart = lastBlockStart
      lastBlockSeparatedByBlankLine = sawBlankSinceLastBlock
    }
    lastBlockStart = baseOffset + blockOffset
    sawBlankSinceLastBlock = false
  }

  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) {
      if (blocks.length > 0) sawBlankSinceLastBlock = true
      advanceLine()
      continue
    }

    const blockStartOffset = offset

    // Fenced code block (supports unclosed trailing fence while streaming)
    const fenceMatch = /^```([^\s`]*)\s*$/.exec(line.trimEnd())
    if (fenceMatch) {
      recordBlockStart(blockStartOffset)
      const language = fenceMatch[1] || ''
      const start = index
      advanceLine()
      const codeLines: string[] = []
      while (index < lines.length && !/^```\s*$/.test(lines[index].trimEnd())) {
        codeLines.push(lines[index])
        advanceLine()
      }
      const isClosed = index < lines.length
      if (isClosed) advanceLine()
      hasUnclosedCodeFence = !isClosed
      const code = codeLines.join('\n')
      blocks.push({
        kind: 'code',
        language,
        code,
        raw: lines.slice(start, index).join('\n'),
      })
      continue
    }

    // Heading (#, ##, ###)
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line)
    if (headingMatch) {
      recordBlockStart(blockStartOffset)
      hasUnclosedCodeFence = false
      blocks.push({
        kind: 'heading',
        level: headingMatch[1].length as 1 | 2 | 3,
        text: headingMatch[2],
        raw: line,
      })
      advanceLine()
      continue
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      recordBlockStart(blockStartOffset)
      hasUnclosedCodeFence = false
      const start = index
      const items: string[] = []
      while (index < lines.length && /^\s*[-*]\s+/.test(lines[index])) {
        items.push(lines[index].replace(/^\s*[-*]\s+/, ''))
        advanceLine()
      }
      blocks.push({
        kind: 'ul',
        items,
        raw: lines.slice(start, index).join('\n'),
      })
      continue
    }

    // Ordered list
    const olStartMatch = /^\s*(\d+)\.\s+/.exec(line)
    if (olStartMatch) {
      recordBlockStart(blockStartOffset)
      hasUnclosedCodeFence = false
      const start = index
      const startNum = Number.parseInt(olStartMatch[1], 10) || 1
      const items: string[] = []
      while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index])) {
        items.push(lines[index].replace(/^\s*\d+\.\s+/, ''))
        advanceLine()
      }
      blocks.push({
        kind: 'ol',
        items,
        start: startNum,
        raw: lines.slice(start, index).join('\n'),
      })
      continue
    }

    // Paragraph (stop before blank line, fence, heading, or list)
    recordBlockStart(blockStartOffset)
    hasUnclosedCodeFence = false
    const start = index
    const paragraphLines: string[] = [line]
    advanceLine()
    while (
      index < lines.length
      && lines[index].trim().length > 0
      && !/^```/.test(lines[index].trimEnd())
      && !/^#{1,3}\s+/.test(lines[index])
      && !/^\s*(?:[-*]|\d+\.)\s+/.test(lines[index])
    ) {
      paragraphLines.push(lines[index])
      advanceLine()
    }
    const text = paragraphLines.join('\n')
    blocks.push({
      kind: 'paragraph',
      text,
      raw: lines.slice(start, index).join('\n'),
    })
  }

  return {
    blocks,
    lastBlockStart,
    prevBlockStart,
    lastBlockSeparatedByBlankLine,
    hasUnclosedCodeFence,
  }
}

export function parseMarkdownBlocks(source: string): MarkdownBlockModel[] {
  return parseMarkdownSlice(normalizeMarkdownSource(source), 0).blocks
}

function buildParseCache(
  normalized: string,
  prefixBlocks: MarkdownBlockModel[],
  sliceResult: ParsedSliceResult,
  fallbackTailStartOffset: number,
): MarkdownParseCache {
  const { blocks: tailBlocks, lastBlockStart, prevBlockStart, lastBlockSeparatedByBlankLine, hasUnclosedCodeFence } = sliceResult
  const blocks = prefixBlocks.length > 0 ? [...prefixBlocks, ...tailBlocks] : tailBlocks

  if (tailBlocks.length === 0) {
    return {
      normalized,
      blocks,
      safePrefixCount: prefixBlocks.length,
      tailStartOffset: fallbackTailStartOffset,
      hasUnclosedCodeFence: false,
    }
  }

  if (tailBlocks.length === 1) {
    return {
      normalized,
      blocks,
      safePrefixCount: prefixBlocks.length,
      tailStartOffset: lastBlockStart,
      hasUnclosedCodeFence,
    }
  }

  const prevTailBlock = tailBlocks[tailBlocks.length - 2]
  const canPrevListMergeWithLastLine = (prevTailBlock.kind === 'ul' || prevTailBlock.kind === 'ol')
    && !lastBlockSeparatedByBlankLine
    && !normalized.includes('\n', lastBlockStart)

  if (canPrevListMergeWithLastLine) {
    return {
      normalized,
      blocks,
      safePrefixCount: blocks.length - 2,
      tailStartOffset: prevBlockStart,
      hasUnclosedCodeFence,
    }
  }

  return {
    normalized,
    blocks,
    safePrefixCount: blocks.length - 1,
    tailStartOffset: lastBlockStart,
    hasUnclosedCodeFence,
  }
}

export function parseMarkdownBlocksIncremental(
  source: string,
  cache: MarkdownParseCache | null,
): MarkdownParseCache {
  const normalized = normalizeMarkdownSource(source)

  if (cache && normalized === cache.normalized) {
    return cache
  }

  if (
    cache
    && cache.safePrefixCount > 0
    && normalized.length > cache.normalized.length
    && normalized.slice(0, cache.normalized.length) === cache.normalized
  ) {
    const prefixBlocks = cache.blocks.slice(0, cache.safePrefixCount)
    const sliceResult = parseMarkdownSlice(normalized.slice(cache.tailStartOffset), cache.tailStartOffset)
    return buildParseCache(normalized, prefixBlocks, sliceResult, cache.tailStartOffset)
  }

  const fullResult = parseMarkdownSlice(normalized, 0)
  return buildParseCache(normalized, [], fullResult, 0)
}

// Pure React inline tokenizer: supports `code`, **bold**, and *italic* without HTML injection.
function renderInline(text: string): ReactNode[] {
  if (!text.includes('`') && !text.includes('*')) return [text]
  const nodes: ReactNode[] = []
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let keyIndex = 0

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }
    if (match[1] !== undefined) {
      nodes.push(
        <code
          key={keyIndex++}
          className="rounded bg-muted/80 px-1 py-0.5 font-mono text-[11px] text-foreground"
        >
          {match[1]}
        </code>,
      )
    } else if (match[2] !== undefined) {
      nodes.push(
        <strong key={keyIndex++} className="font-semibold">
          {match[2]}
        </strong>,
      )
    } else if (match[3] !== undefined) {
      nodes.push(<em key={keyIndex++}>{match[3]}</em>)
    }
    lastIndex = pattern.lastIndex
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes
}

const CodeBlock = memo(function CodeBlock({
  language,
  code,
  copyLabel,
  copiedLabel,
}: {
  language: string
  code: string
  copyLabel: string
  copiedLabel: string
}) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current)
  }, [])

  const handleCopy = () => {
    if (!navigator.clipboard?.writeText) return
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), 1500)
    }).catch(() => {
      // Clipboard may be unavailable in restricted contexts.
    })
  }

  return (
    <div className="my-1.5 overflow-hidden rounded-lg border border-border/70 bg-muted/50">
      <div className="flex items-center justify-between border-b border-border/50 bg-muted/70 px-2.5 py-1 text-[10px] text-muted-foreground">
        <span className="font-mono uppercase tracking-wider">{language || 'text'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          aria-label={copied ? copiedLabel : copyLabel}
        >
          {copied ? <Check className="h-2.5 w-2.5 text-emerald-500" /> : <Copy className="h-2.5 w-2.5" />}
          <span>{copied ? copiedLabel : copyLabel}</span>
        </button>
      </div>
      <pre className="overflow-x-auto px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  )
})

const MarkdownBlock = memo(function MarkdownBlock({
  block,
  copyLabel,
  copiedLabel,
}: {
  block: MarkdownBlockModel
  copyLabel: string
  copiedLabel: string
}) {
  switch (block.kind) {
    case 'code':
      return (
        <CodeBlock
          language={block.language}
          code={block.code}
          copyLabel={copyLabel}
          copiedLabel={copiedLabel}
        />
      )
    case 'heading': {
      const cls = block.level === 1
        ? 'text-[13px] font-semibold tracking-tight'
        : block.level === 2
          ? 'text-xs font-semibold'
          : 'text-xs font-medium text-foreground/90'
      return <p className={cls}>{renderInline(block.text)}</p>
    }
    case 'ul':
      return (
        <ul className="list-disc space-y-0.5 pl-4">
          {block.items.map((item, idx) => (
            <li key={idx} className="break-words">{renderInline(item)}</li>
          ))}
        </ul>
      )
    case 'ol':
      return (
        <ol start={block.start} className="list-decimal space-y-0.5 pl-4">
          {block.items.map((item, idx) => (
            <li key={idx} className="break-words">{renderInline(item)}</li>
          ))}
        </ol>
      )
    case 'paragraph':
      return (
        <p className="whitespace-pre-wrap break-words">{renderInline(block.text)}</p>
      )
  }
})

export const AgentMarkdown = memo(function AgentMarkdown({
  content,
  copyLabel,
  copiedLabel,
}: {
  content: string
  copyLabel: string
  copiedLabel: string
}) {
  const parseCacheRef = useRef<MarkdownParseCache | null>(null)

  // Always invoke hooks unconditionally; fast-path plain prose with no Markdown markers.
  const blocks = useMemo(() => {
    if (!MARKDOWN_SYNTAX_HINT.test(content)) {
      parseCacheRef.current = null
      return null
    }
    const nextCache = parseMarkdownBlocksIncremental(content, parseCacheRef.current)
    parseCacheRef.current = nextCache
    return nextCache.blocks
  }, [content])

  if (!blocks || blocks.length === 0) {
    return <p className="whitespace-pre-wrap break-words">{content}</p>
  }

  return (
    <div className="space-y-1.5">
      {blocks.map((block, index) => (
        <MarkdownBlock
          key={index}
          block={block}
          copyLabel={copyLabel}
          copiedLabel={copiedLabel}
        />
      ))}
    </div>
  )
})
