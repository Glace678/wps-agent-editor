import { useCallback, useEffect, useRef, useState } from 'react'
import JSZip from 'jszip'
import { ChevronDown, StickyNote } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import type { PresentationEditOperation, PresentationEditResult, PresentationSlideText } from '@/types/presentation'
import type { PresentationFileSession } from '../utils/presentation-file-session'
import { validateXlsxZipArchive } from '../utils/xlsx-zip-validate'

const OFFICE_REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NOTES_SLIDE_REL_RE = /\/notesSlide$/i

export const MAX_NOTES_INPUT_BYTES = 100 * 1024 * 1024 // 100 MiB
export const MAX_NOTES_SLIDES = 1_000
export const MAX_NOTES_XML_ENTRY_BYTES = 2 * 1024 * 1024 // 2 MiB
export const MAX_NOTES_TOTAL_DECOMPRESSED_BYTES = 16 * 1024 * 1024 // 16 MiB

export interface ReadSlideNotesOptions {
  maxInputBytes?: number
  maxSlides?: number
  maxXmlEntryBytes?: number
  maxTotalDecompressedBytes?: number
}

type StreamableZipObject = JSZip.JSZipObject & {
  internalStream?: (type: 'uint8array') => JSZip.JSZipStreamHelper<Uint8Array>
}

interface DecompressionBudget {
  remaining: number
}

const NOTES_UTF8_DECODER = new TextDecoder('utf-8')

function resolveZipTarget(baseDir: string, target: string): string {
  const cleaned = target.replace(/\\/g, '/')
  const parts = (cleaned.startsWith('/') ? cleaned : `${baseDir}/${cleaned}`).split('/')
  const out: string[] = []
  for (const seg of parts) {
    if (!seg || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return out.join('/')
}

async function readBoundedZipText(
  entry: JSZip.JSZipObject,
  maxEntryBytes: number,
  budget: DecompressionBudget,
): Promise<string | null> {
  const streamable = entry as StreamableZipObject
  if (typeof streamable.internalStream !== 'function') {
    return null
  }
  return new Promise<string | null>((resolve) => {
    const stream = streamable.internalStream!('uint8array')
    const chunks: Uint8Array[] = []
    let entryBytes = 0
    let settled = false

    const abort = () => {
      if (settled) return
      settled = true
      chunks.length = 0
      stream.pause()
      resolve(null)
    }

    stream
      .on('data', (chunk) => {
        if (settled) return
        const len = chunk.byteLength
        entryBytes += len
        if (entryBytes > maxEntryBytes || len > budget.remaining) {
          abort()
          return
        }
        budget.remaining -= len
        chunks.push(chunk)
      })
      .on('error', () => {
        abort()
      })
      .on('end', () => {
        if (settled) return
        settled = true
        const combined = new Uint8Array(entryBytes)
        let offset = 0
        for (const chunk of chunks) {
          combined.set(chunk, offset)
          offset += chunk.byteLength
        }
        chunks.length = 0
        resolve(NOTES_UTF8_DECODER.decode(combined))
      })
      .resume()
  })
}

function extractNotesPlainTextFromXml(xml: string): string {
  if (typeof DOMParser === 'undefined') return ''
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  if (doc.querySelector('parsererror')) return ''
  const paragraphs: string[] = []
  for (const sp of Array.from(doc.getElementsByTagName('*'))) {
    if (sp.localName !== 'sp') continue
    const ph = Array.from(sp.getElementsByTagName('*')).find((el) => el.localName === 'ph')
    const phType = ph?.getAttribute('type') ?? ''
    if (phType && phType !== 'body') continue
    for (const p of Array.from(sp.getElementsByTagName('*'))) {
      if (p.localName !== 'p') continue
      const texts: string[] = []
      for (const node of Array.from(p.getElementsByTagName('*'))) {
        if (node.localName === 't' && node.textContent) texts.push(node.textContent)
        else if (node.localName === 'br') texts.push('\n')
      }
      const line = texts.join('')
      if (line.length > 0) paragraphs.push(line)
    }
  }
  return paragraphs.join('\n')
}

export async function readAllSlideNotesFromBuffer(
  buffer: ArrayBuffer,
  options?: ReadSlideNotesOptions,
): Promise<Map<number, string> | null> {
  if (typeof DOMParser === 'undefined') return null

  const maxInputBytes = options?.maxInputBytes ?? MAX_NOTES_INPUT_BYTES
  const maxSlides = options?.maxSlides ?? MAX_NOTES_SLIDES
  const maxXmlEntryBytes = options?.maxXmlEntryBytes ?? MAX_NOTES_XML_ENTRY_BYTES
  const maxTotalDecompressedBytes = options?.maxTotalDecompressedBytes ?? MAX_NOTES_TOTAL_DECOMPRESSED_BYTES

  if (buffer.byteLength > maxInputBytes) {
    console.warn(`[PresentationNotes] Aborting notes preload: input size ${buffer.byteLength} exceeds limit ${maxInputBytes}`)
    return null
  }

  try {
    validateXlsxZipArchive(buffer)
  } catch (err) {
    console.warn('[PresentationNotes] Aborting notes preload: ZIP archive validation failed:', err)
    return null
  }

  const zip = await JSZip.loadAsync(buffer)
  const budget: DecompressionBudget = { remaining: maxTotalDecompressedBytes }

  const presEntry = zip.file('ppt/presentation.xml')
  const presRelsEntry = zip.file('ppt/_rels/presentation.xml.rels')
  if (!presEntry || !presRelsEntry) return null

  const presXml = await readBoundedZipText(presEntry, maxXmlEntryBytes, budget)
  if (presXml === null) {
    console.warn('[PresentationNotes] Aborting notes preload: presentation.xml exceeded decompression bounds')
    return null
  }
  const presRelsXml = await readBoundedZipText(presRelsEntry, maxXmlEntryBytes, budget)
  if (presRelsXml === null) {
    console.warn('[PresentationNotes] Aborting notes preload: presentation.xml.rels exceeded decompression bounds')
    return null
  }
  if (!presXml || !presRelsXml) return null

  const parser = new DOMParser()
  const presDoc = parser.parseFromString(presXml, 'application/xml')
  const relsDoc = parser.parseFromString(presRelsXml, 'application/xml')
  if (presDoc.querySelector('parsererror') || relsDoc.querySelector('parsererror')) return null

  const targets = new Map<string, string>()
  for (const el of Array.from(relsDoc.getElementsByTagName('*'))) {
    if (el.localName !== 'Relationship') continue
    const id = el.getAttribute('Id')
    const target = el.getAttribute('Target')
    if (id && target) targets.set(id, resolveZipTarget('ppt', target))
  }

  const sldIds = Array.from(presDoc.getElementsByTagName('*')).filter((el) => el.localName === 'sldId')
  if (sldIds.length > maxSlides) {
    console.warn(`[PresentationNotes] Aborting notes preload: slide count ${sldIds.length} exceeds limit ${maxSlides}`)
    return null
  }

  const result = new Map<number, string>()
  const slideRelsCache = new Map<string, string | null>()
  const notesTextCache = new Map<string, string>()

  for (let i = 0; i < sldIds.length; i += 1) {
    const rId = sldIds[i].getAttributeNS(OFFICE_REL_NS, 'id') || sldIds[i].getAttribute('r:id')
    const slidePath = rId ? targets.get(rId) : undefined
    if (!slidePath) continue
    const slash = slidePath.lastIndexOf('/')
    const slideDir = slash >= 0 ? slidePath.slice(0, slash) : ''
    const slideName = slash >= 0 ? slidePath.slice(slash + 1) : slidePath
    const slideRelsPath = resolveZipTarget(slideDir, `_rels/${slideName}.rels`)

    let notesPath = slideRelsCache.get(slideRelsPath)
    if (notesPath === undefined) {
      const slideRelsEntry = zip.file(slideRelsPath)
      if (!slideRelsEntry) {
        notesPath = null
      } else {
        const slideRelsXml = await readBoundedZipText(slideRelsEntry, maxXmlEntryBytes, budget)
        if (slideRelsXml === null) {
          console.warn(`[PresentationNotes] Aborting notes preload: ${slideRelsPath} exceeded decompression bounds`)
          return null
        }
        const slideRelsDoc = parser.parseFromString(slideRelsXml, 'application/xml')
        if (slideRelsDoc.querySelector('parsererror')) {
          notesPath = null
        } else {
          const notesRel = Array.from(slideRelsDoc.getElementsByTagName('*')).find(
            (el) => el.localName === 'Relationship' && NOTES_SLIDE_REL_RE.test(el.getAttribute('Type') ?? ''),
          )
          const notesTarget = notesRel?.getAttribute('Target')
          notesPath = notesTarget ? resolveZipTarget(slideDir, notesTarget) : null
        }
      }
      slideRelsCache.set(slideRelsPath, notesPath)
    }

    if (!notesPath) {
      result.set(i, '')
      continue
    }

    let notesText = notesTextCache.get(notesPath)
    if (notesText === undefined) {
      const notesEntry = zip.file(notesPath)
      if (!notesEntry) {
        notesText = ''
      } else {
        const notesXml = await readBoundedZipText(notesEntry, maxXmlEntryBytes, budget)
        if (notesXml === null) {
          console.warn(`[PresentationNotes] Aborting notes preload: ${notesPath} exceeded decompression bounds`)
          return null
        }
        notesText = notesXml ? extractNotesPlainTextFromXml(notesXml) : ''
      }
      notesTextCache.set(notesPath, notesText)
    }

    result.set(i, notesText)
  }
  return result
}

const NOTES_COMMIT_DEBOUNCE_MS = 600

export interface PresentationNotesController {
  showNotes: boolean
  setShowNotes: (value: boolean | ((prev: boolean) => boolean)) => void
  notesText: string
  notesLoading: boolean
  notesSaving: boolean
  currentSlide: number
  slideCount: number
  disabled: boolean
  onNotesChange: (next: string) => void
  onNotesBlur: () => void
  commit: () => Promise<boolean>
  hasDraft: () => boolean
  getNotesSync: (slideIndex: number) => string | undefined
  getNotesForPrint: (slideIndex: number) => Promise<string>
  preloadAllNotes: () => Promise<ReadonlyMap<number, string> | null>
  clearCachedNotes: () => number
}

interface UsePresentationNotesOptions {
  file: PresentationFileSession
  viewerReady: boolean
  contentRevision: number
  currentSlide: number
  slideCount: number
  loading: boolean
  isPresenting: boolean
  inspectSlide: (slideIndex: number) => Promise<PresentationSlideText | null>
  executeEditOperation: (operation: PresentationEditOperation) => Promise<PresentationEditResult | null>
}

export function usePresentationNotes({
  file,
  viewerReady,
  contentRevision,
  currentSlide,
  slideCount,
  loading,
  isPresenting,
  inspectSlide,
  executeEditOperation,
}: UsePresentationNotesOptions): PresentationNotesController {
  const [showNotes, setShowNotes] = useState(false)
  const [notesText, setNotesText] = useState('')
  const [notesLoading, setNotesLoading] = useState(false)
  const [notesSaving, setNotesSaving] = useState(false)

  const activeFileRef = useRef(file)
  activeFileRef.current = file
  const activeSlideRef = useRef(currentSlide)
  activeSlideRef.current = currentSlide

  const loadedSlideRef = useRef<number | null>(null)
  const committedTextRef = useRef('')
  const draftTextRef = useRef('')
  const debounceTimerRef = useRef<number | null>(null)
  const inspectTokenRef = useRef(0)
  const notesCacheRef = useRef<Map<number, string>>(new Map())
  const dirtyDraftsRef = useRef<Map<number, { text: string; baseline: string }>>(new Map())
  const inFlightCommitRef = useRef<{ file: PresentationFileSession; promise: Promise<boolean> } | null>(null)

  const clearDebounce = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
  }, [])

  const commitForSlide = useCallback(async (
    slideIndex: number,
    text: string,
    baseline: string,
  ): Promise<boolean> => {
    if (text === baseline) return true
    const targetFile = file
    const previousInFlight = inFlightCommitRef.current
    if (previousInFlight && previousInFlight.file === targetFile) {
      await previousInFlight.promise
    }

    let resolveCommit!: (ok: boolean) => void
    const promise = new Promise<boolean>((resolve) => { resolveCommit = resolve })
    const entry = { file: targetFile, promise }
    inFlightCommitRef.current = entry
    if (activeFileRef.current === targetFile) {
      setNotesSaving(true)
    }

    void (async () => {
      try {
        const result = await executeEditOperation({
          type: 'updateNotes',
          slideIndex,
          notes: text,
        })
        const ok = Boolean(result)
        if (activeFileRef.current === targetFile) {
          if (ok) {
            notesCacheRef.current.set(slideIndex, text)
            const pending = dirtyDraftsRef.current.get(slideIndex)
            if (!pending || pending.text === text) {
              dirtyDraftsRef.current.delete(slideIndex)
            }
            if (loadedSlideRef.current === slideIndex) {
              committedTextRef.current = text
            }
          } else {
            // Retain failed draft so revisiting the slide never silently discards it.
            const pending = dirtyDraftsRef.current.get(slideIndex)
            if (!pending) {
              dirtyDraftsRef.current.set(slideIndex, { text, baseline })
            }
            notesCacheRef.current.set(slideIndex, text)
            if (loadedSlideRef.current === slideIndex && committedTextRef.current === text) {
              committedTextRef.current = baseline
            }
          }
        }
        resolveCommit(ok)
      } catch {
        if (activeFileRef.current === targetFile) {
          if (!dirtyDraftsRef.current.has(slideIndex)) {
            dirtyDraftsRef.current.set(slideIndex, { text, baseline })
          }
          notesCacheRef.current.set(slideIndex, text)
          if (loadedSlideRef.current === slideIndex && committedTextRef.current === text) {
            committedTextRef.current = baseline
          }
        }
        resolveCommit(false)
      } finally {
        if (inFlightCommitRef.current === entry) {
          inFlightCommitRef.current = null
        }
        if (activeFileRef.current === targetFile) {
          setNotesSaving(false)
        }
      }
    })()

    return promise
  }, [executeEditOperation, file])

  const commit = useCallback(async (): Promise<boolean> => {
    clearDebounce()
    const inFlight = inFlightCommitRef.current
    if (inFlight && inFlight.file === file) {
      const prevOk = await inFlight.promise
      if (!prevOk) return false
    }
    const slideIndex = loadedSlideRef.current
    if (slideIndex === null) return true
    const nextText = draftTextRef.current
    const baseline = committedTextRef.current
    if (nextText === baseline) return true
    return commitForSlide(slideIndex, nextText, baseline)
  }, [clearDebounce, commitForSlide, file])

  const commitRef = useRef(commit)
  commitRef.current = commit
  const commitForSlideRef = useRef(commitForSlide)
  commitForSlideRef.current = commitForSlide

  const hasDraft = useCallback(
    () => Boolean(
      inFlightCommitRef.current?.file === file
      || dirtyDraftsRef.current.size > 0
      || (loadedSlideRef.current !== null && draftTextRef.current !== committedTextRef.current),
    ),
    [file],
  )

  const onNotesChange = useCallback((next: string) => {
    draftTextRef.current = next
    setNotesText(next)
    const targetSlide = loadedSlideRef.current ?? activeSlideRef.current
    const baseline = committedTextRef.current
    if (loadedSlideRef.current !== null) {
      notesCacheRef.current.set(loadedSlideRef.current, next)
    }
    if (next === baseline) {
      dirtyDraftsRef.current.delete(targetSlide)
    } else {
      dirtyDraftsRef.current.set(targetSlide, { text: next, baseline })
    }
    clearDebounce()
    if (next === baseline) return
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null
      if (activeFileRef.current !== file) return
      if (loadedSlideRef.current !== targetSlide) return
      const currentDraft = draftTextRef.current
      if (currentDraft === committedTextRef.current) return
      void commitForSlideRef.current(targetSlide, currentDraft, committedTextRef.current)
    }, NOTES_COMMIT_DEBOUNCE_MS)
  }, [clearDebounce, file])

  const onNotesBlur = useCallback(() => {
    void commit()
  }, [commit])

  // Flush draft when leaving a slide or entering fullscreen presentation.
  const prevFileRef = useRef(file)
  const prevSlideRef = useRef(currentSlide)
  const prevPresentingRef = useRef(isPresenting)

  useEffect(() => {
    const fileChanged = prevFileRef.current !== file
    const slideChanged = prevSlideRef.current !== currentSlide
    const startedPresenting = !prevPresentingRef.current && isPresenting
    const previousSlide = prevSlideRef.current

    prevFileRef.current = file
    prevSlideRef.current = currentSlide
    prevPresentingRef.current = isPresenting

    if (fileChanged) {
      clearDebounce()
      inspectTokenRef.current += 1
      notesCacheRef.current.clear()
      dirtyDraftsRef.current.clear()
      loadedSlideRef.current = null
      committedTextRef.current = ''
      draftTextRef.current = ''
      setNotesText('')
      setNotesLoading(false)
      setNotesSaving(false)
      return
    }

    if (slideChanged || startedPresenting) {
      clearDebounce()
      if (loadedSlideRef.current === previousSlide && draftTextRef.current !== committedTextRef.current) {
        const pendingText = draftTextRef.current
        const pendingBaseline = committedTextRef.current
        dirtyDraftsRef.current.set(previousSlide, { text: pendingText, baseline: pendingBaseline })
        void commitForSlideRef.current(previousSlide, pendingText, pendingBaseline)
      }
    }
  }, [clearDebounce, currentSlide, file, isPresenting])

  // Reset cache when visual content changes (add/delete/duplicate/reload/etc.).
  const prevContentRevisionRef = useRef(contentRevision)
  useEffect(() => {
    if (prevContentRevisionRef.current !== contentRevision) {
      prevContentRevisionRef.current = contentRevision
      notesCacheRef.current.clear()
    }
  }, [contentRevision])

  // Sync current slide notes via Inspect when slide, file, or content revision changes.
  useEffect(() => {
    if (!viewerReady || loading || slideCount <= 0) {
      return
    }
    const token = ++inspectTokenRef.current
    const targetSlide = currentSlide
    const dirtyDraft = dirtyDraftsRef.current.get(targetSlide)
    const cached = notesCacheRef.current.get(targetSlide)
    if (dirtyDraft) {
      loadedSlideRef.current = targetSlide
      committedTextRef.current = dirtyDraft.baseline
      draftTextRef.current = dirtyDraft.text
      setNotesText(dirtyDraft.text)
    } else if (cached !== undefined) {
      loadedSlideRef.current = targetSlide
      committedTextRef.current = cached
      draftTextRef.current = cached
      setNotesText(cached)
    }
    setNotesLoading(true)

    void inspectSlide(targetSlide).then((slide) => {
      if (token !== inspectTokenRef.current || activeFileRef.current !== file) return
      const nextNotes = slide?.notes ?? ''
      const pendingDraft = dirtyDraftsRef.current.get(targetSlide)
      // Preserve active user typing or any unpersisted failed draft instead of overwriting with stale disk notes.
      const userEditedCurrentSlide = loadedSlideRef.current === targetSlide
        && draftTextRef.current !== committedTextRef.current
      loadedSlideRef.current = targetSlide
      if (pendingDraft) {
        notesCacheRef.current.set(targetSlide, pendingDraft.text)
        committedTextRef.current = nextNotes
        if (!userEditedCurrentSlide) {
          draftTextRef.current = pendingDraft.text
          setNotesText(pendingDraft.text)
        }
      } else if (!userEditedCurrentSlide) {
        notesCacheRef.current.set(targetSlide, nextNotes)
        committedTextRef.current = nextNotes
        draftTextRef.current = nextNotes
        setNotesText(nextNotes)
      }
      setNotesLoading(false)
    })
  }, [contentRevision, currentSlide, file, inspectSlide, loading, slideCount, viewerReady])

  useEffect(() => () => {
    clearDebounce()
  }, [clearDebounce])

  const getNotesSync = useCallback((slideIndex: number): string | undefined => {
    if (loadedSlideRef.current === slideIndex) {
      return draftTextRef.current
    }
    return notesCacheRef.current.get(slideIndex)
  }, [])

  const getNotesForPrint = useCallback(async (slideIndex: number): Promise<string> => {
    if (loadedSlideRef.current === slideIndex) {
      return draftTextRef.current
    }
    const slide = await inspectSlide(slideIndex)
    const text = slide?.notes ?? ''
    if (activeFileRef.current === file) {
      notesCacheRef.current.set(slideIndex, text)
    }
    return text
  }, [file, inspectSlide])

  const preloadAllNotes = useCallback(async (): Promise<ReadonlyMap<number, string> | null> => {
    const buffer = file.bytes
    if (!buffer) return null
    try {
      const parsed = await readAllSlideNotesFromBuffer(buffer)
      if (!parsed || activeFileRef.current !== file) return null
      const merged = new Map<number, string>()
      for (const [slideIndex, text] of parsed) {
        if (loadedSlideRef.current === slideIndex) {
          merged.set(slideIndex, draftTextRef.current)
        } else if (dirtyDraftsRef.current.has(slideIndex)) {
          merged.set(slideIndex, dirtyDraftsRef.current.get(slideIndex)!.text)
        } else {
          notesCacheRef.current.set(slideIndex, text)
          merged.set(slideIndex, text)
        }
      }
      return merged
    } catch {
      return null
    }
  }, [file])

  const clearCachedNotes = useCallback((): number => {
    let evicted = 0
    for (const slideIndex of [...notesCacheRef.current.keys()]) {
      if (slideIndex === loadedSlideRef.current || dirtyDraftsRef.current.has(slideIndex)) {
        continue
      }
      notesCacheRef.current.delete(slideIndex)
      evicted += 1
    }
    return evicted
  }, [])

  return {
    showNotes,
    setShowNotes,
    notesText,
    notesLoading,
    notesSaving,
    currentSlide,
    slideCount,
    disabled: loading || slideCount <= 0,
    onNotesChange,
    onNotesBlur,
    commit,
    hasDraft,
    getNotesSync,
    getNotesForPrint,
    preloadAllNotes,
    clearCachedNotes,
  }
}

interface PresentationNotesPaneProps {
  notes: PresentationNotesController
  isPresenting: boolean
}

export function PresentationNotesPane({ notes, isPresenting }: PresentationNotesPaneProps) {
  const { t } = useTranslation()

  if (!notes.showNotes || isPresenting) return null

  return (
    <section
      className="presentation-notes-pane"
      aria-label={t('presentationViewer.speakerNotes')}
      data-testid="presentation-notes-pane"
    >
      <div className="presentation-notes-header">
        <div className="presentation-notes-title">
          <StickyNote className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t('presentationViewer.speakerNotes')}</span>
          {notes.slideCount > 0 ? (
            <span className="presentation-notes-slide-badge">
              {t('presentationViewer.slideLabel', { number: notes.currentSlide + 1 })}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="presentation-icon-button presentation-notes-collapse-button"
          aria-label={t('presentationViewer.hideNotes')}
          title={t('presentationViewer.hideNotes')}
          data-testid="presentation-notes-collapse"
          onClick={() => notes.setShowNotes(false)}
        >
          <ChevronDown />
        </button>
      </div>
      <textarea
        className="presentation-notes-textarea"
        aria-label={t('presentationViewer.speakerNotes')}
        placeholder={t('presentationViewer.notesPlaceholder')}
        data-testid="presentation-notes-textarea"
        value={notes.notesText}
        disabled={notes.disabled}
        onChange={(event) => notes.onNotesChange(event.target.value)}
        onBlur={notes.onNotesBlur}
      />
    </section>
  )
}
