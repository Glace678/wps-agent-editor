import {
  buildTextIndex,
  type PresentationData,
  type TextIndexEntry,
} from '@aiden0z/pptx-renderer'
import type { PresentationSlideText } from '@/types/presentation'
import { MAX_OUTLINE_SLIDES } from './presentation-viewer-constants'

interface PresentationOutlineSlide {
  title: string
  body: string
}

export function parseOutlineSlides(outline: string): PresentationSlideText[] {
  const slides: PresentationSlideText[] = []
  let current: PresentationSlideText | null = null

  for (const rawLine of outline.replace(/\r\n?/g, '\n').split('\n')) {
    if (!rawLine.trim()) continue
    const trimmed = rawLine.trim()
    const isBody = /^\s+/.test(rawLine) || /^[-*+]\s+/.test(trimmed)
    const value = trimmed.replace(/^#{1,6}\s+/, '').replace(/^[-*+]\s+/, '').trim()
    if (!value) continue

    if (!isBody || !current) {
      current = { title: value, body: '', notes: '' }
      slides.push(current)
      if (slides.length >= MAX_OUTLINE_SLIDES) break
    } else {
      current.body = current.body ? `${current.body}\n${value}` : value
    }
  }
  return slides
}

function normalizeOutlineText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

export function buildPresentationOutline(presentation: PresentationData | null): PresentationOutlineSlide[] {
  if (!presentation) return []

  try {
    const bySlide = new Map<number, TextIndexEntry[]>()
    for (const entry of buildTextIndex(presentation)) {
      const bucket = bySlide.get(entry.slideIndex)
      if (bucket) bucket.push(entry)
      else bySlide.set(entry.slideIndex, [entry])
    }

    return presentation.slides.map((slide, slideIndex) => {
      const slidePathPrefix = `slides/${slideIndex}/nodes/`
      const titleNodeIds = new Set(
        slide.nodes
          .filter((node) => ['title', 'ctrTitle'].includes(node.placeholder?.type ?? ''))
          .map((node) => node.id),
      )
      const excludedNodeIds = new Set(
        slide.nodes
          .filter((node) => ['dt', 'ftr', 'sldNum'].includes(node.placeholder?.type ?? ''))
          .map((node) => node.id),
      )
      const entries = (bySlide.get(slideIndex) ?? [])
        .filter((entry) => (
          entry.nodePath.startsWith(slidePathPrefix)
          && !excludedNodeIds.has(entry.nodeId)
        ))
        .map((entry) => ({ ...entry, text: normalizeOutlineText(entry.text) }))
        .filter((entry) => entry.text)

      const titleEntry = entries.find((entry) => titleNodeIds.has(entry.nodeId))
      if (titleEntry) {
        return {
          title: titleEntry.text.replace(/\n+/g, ' '),
          body: entries
            .filter((entry) => entry.nodePath !== titleEntry.nodePath)
            .map((entry) => entry.text)
            .join('\n'),
        }
      }

      const [fallbackTitleEntry, ...remainingEntries] = entries
      const [title = '', ...fallbackBody] = fallbackTitleEntry?.text.split('\n') ?? []
      return {
        title,
        body: [...fallbackBody, ...remainingEntries.map((entry) => entry.text)]
          .filter(Boolean)
          .join('\n'),
      }
    })
  } catch (error) {
    console.warn('[PresentationViewer] Unable to build presentation outline:', error)
    return presentation.slides.map(() => ({ title: '', body: '' }))
  }
}

export function formatPresentationBridgeText(presentation: PresentationData | null): string {
  const slides = buildPresentationOutline(presentation)
  if (slides.length === 0) return ''
  const header = `[Presentation: ${slides.length} ${slides.length === 1 ? 'slide' : 'slides'}]`
  const sections = slides.map((slide, index) => {
    const heading = slide.title ? `--- Slide ${index + 1}: ${slide.title} ---` : `--- Slide ${index + 1} ---`
    return slide.body ? `${heading}\n${slide.body}` : heading
  })
  return `${header}\n${sections.join('\n\n')}`
}

export function mainSlideElement(host: HTMLElement | null): HTMLElement | null {
  const wrapper = host?.firstElementChild
  const slide = wrapper?.firstElementChild
  return slide instanceof HTMLElement ? slide : null
}
