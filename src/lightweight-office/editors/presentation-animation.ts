import type { PptxViewer } from '@aiden0z/pptx-renderer'
import JSZip from 'jszip'
import { normalizePath } from '@/lib/path'

export type PresentationAnimationKind = 'entrance' | 'emphasis' | 'exit'
export type PresentationTransitionKind = 'fade' | 'push' | 'wipe' | 'split' | 'cover' | 'uncover'

interface PresentationAnimationAction {
  nodeId: string
  kind: PresentationAnimationKind
}

export interface PresentationAnimationStep {
  actions: PresentationAnimationAction[]
}

export interface PresentationTransition {
  kind: PresentationTransitionKind
  durationMs: number
}

export interface PresentationSlideMotion {
  steps: PresentationAnimationStep[]
  transition: PresentationTransition
}

export interface PresentationAnimationRuntime {
  slideIndex: number
  steps: PresentationAnimationStep[]
  nextStep: number
  slideElement: HTMLElement | null
}

const MAX_PPTX_INPUT_BYTES = 100 * 1024 * 1024
const MAX_PPTX_ENTRIES = 10000
const OFFICE_RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const STRICT_OFFICE_RELATIONSHIPS_NS = 'http://purl.oclc.org/ooxml/officeDocument/relationships'
const OFFICE_RELATIONSHIPS_NAMESPACES = new Set([
  OFFICE_RELATIONSHIPS_NS,
  STRICT_OFFICE_RELATIONSHIPS_NS,
])
const OFFICE_DOCUMENT_REL_TYPES = new Set([
  `${OFFICE_RELATIONSHIPS_NS}/officeDocument`,
  `${STRICT_OFFICE_RELATIONSHIPS_NS}/officeDocument`,
])
const DEFAULT_PRESENTATION_PATH = 'ppt/presentation.xml'
const MAX_PPTX_SLIDES = 1000
const MAX_SLIDE_XML_BYTES = 5 * 1024 * 1024
const ZIP_EXTRACT_CONCURRENCY = 6

function normalizeZipPath(baseDirectory: string, target: string): string {
  let cleanTarget = normalizePath(target)
  // A relationship Target starting with '/' is an absolute package reference and
  // must resolve from the package root, not relative to baseDirectory (otherwise
  // a '/ppt/...' target becomes 'ppt/ppt/...' and the slide XML is silently lost).
  if (cleanTarget.startsWith('/')) {
    cleanTarget = cleanTarget.slice(1)
    baseDirectory = ''
  }
  const segments = `${baseDirectory}/${cleanTarget}`.split('/')
  const normalized: string[] = []
  for (const segment of segments) {
    if (!segment || segment === '.') continue
    if (segment === '..') normalized.pop()
    else normalized.push(segment)
  }
  return normalized.join('/')
}

/** Run `fn` over items with bounded concurrency to avoid exploding memory/CPU. */
async function boundedMap<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= items.length) return
        results[index] = await fn(items[index] as T, index)
      }
    },
  )
  await Promise.all(workers)
  return results
}

export interface PptxZipXmlReader {
  readSlideXml(slideIndex: number): Promise<string>
  readSlideXmlBatch(slideIndexes?: readonly number[]): Promise<string[]>
  dispose(): void
}

interface OpenedPptxZip {
  zip: JSZip
  entryByLowerPath: Map<string, JSZip.JSZipObject>
  slidePaths: string[]
}

function findZipEntry(
  zip: JSZip,
  entryByLowerPath: ReadonlyMap<string, JSZip.JSZipObject>,
  targetPath: string,
): JSZip.JSZipObject | null {
  if (!targetPath) return null
  const exact = zip.file(targetPath)
  if (exact && !exact.dir) return exact
  const normalized = normalizeZipPath('', targetPath)
  if (!normalized) return null
  return entryByLowerPath.get(normalized.toLowerCase()) ?? null
}

function getSlideRelationshipId(
  element: Element,
  relationshipTargets: ReadonlyMap<string, string>,
): string | null {
  const direct =
    element.getAttributeNS(OFFICE_RELATIONSHIPS_NS, 'id')
    || element.getAttributeNS(STRICT_OFFICE_RELATIONSHIPS_NS, 'id')
    || element.getAttribute('r:id')
  if (direct) return direct

  const attributes = Array.from(element.attributes)
  const namespacedMatch = attributes.find(
    (attribute) =>
      attribute.localName === 'id'
      && attribute.namespaceURI !== null
      && OFFICE_RELATIONSHIPS_NAMESPACES.has(attribute.namespaceURI),
  )
  if (namespacedMatch?.value) return namespacedMatch.value

  const prefixedFallback = attributes.find(
    (attribute) =>
      attribute.name.includes(':')
      && attribute.localName === 'id'
      && relationshipTargets.has(attribute.value),
  )
  return prefixedFallback?.value || null
}

export function createPptxZipXmlReader(input: ArrayBuffer): PptxZipXmlReader {
  let sourceInput: ArrayBuffer | null = input
  let disposed = false
  let openedZip: OpenedPptxZip | null = null
  let openPromise: Promise<OpenedPptxZip | null> | null = null

  const ensureOpen = (): Promise<OpenedPptxZip | null> => {
    if (disposed) return Promise.resolve(null)
    if (openedZip) return Promise.resolve(openedZip)
    if (openPromise) return openPromise

    const buffer = sourceInput
    // Fail closed on obviously oversized input to avoid zip-bomb / memory blowups.
    if (!buffer || buffer.byteLength > MAX_PPTX_INPUT_BYTES) {
      sourceInput = null
      openPromise = Promise.resolve(null)
      return openPromise
    }

    openPromise = (async () => {
      const zip = await JSZip.loadAsync(buffer)
      if (disposed) return null
      if (Object.keys(zip.files).length > MAX_PPTX_ENTRIES || typeof DOMParser === 'undefined') {
        sourceInput = null
        return null
      }

      const entryByLowerPath = new Map<string, JSZip.JSZipObject>()
      for (const [name, entry] of Object.entries(zip.files)) {
        if (entry.dir) continue
        const normalized = normalizeZipPath('', name).toLowerCase()
        if (normalized && !entryByLowerPath.has(normalized)) {
          entryByLowerPath.set(normalized, entry)
        }
      }

      const parser = new DOMParser()
      let presentationPath = DEFAULT_PRESENTATION_PATH
      const rootRelsEntry = findZipEntry(zip, entryByLowerPath, '_rels/.rels')
      if (rootRelsEntry) {
        const rootRelsXml = await rootRelsEntry.async('string')
        if (disposed) return null
        const rootRelsDocument = parser.parseFromString(rootRelsXml, 'application/xml')
        if (!rootRelsDocument.querySelector('parsererror')) {
          for (const relationship of allElements(rootRelsDocument).filter(
            (element) => element.localName === 'Relationship',
          )) {
            if ((relationship.getAttribute('TargetMode') ?? '').toLowerCase() === 'external') {
              continue
            }
            const type = relationship.getAttribute('Type')
            const target = relationship.getAttribute('Target')
            if (type && OFFICE_DOCUMENT_REL_TYPES.has(type) && target) {
              const resolved = normalizeZipPath('', target)
              if (resolved) {
                presentationPath = resolved
                break
              }
            }
          }
        }
      }

      const normalizedPresentationPath = normalizeZipPath('', presentationPath) || DEFAULT_PRESENTATION_PATH
      const lastSlash = normalizedPresentationPath.lastIndexOf('/')
      const presentationDir = lastSlash >= 0 ? normalizedPresentationPath.slice(0, lastSlash) : ''
      const presentationFileName = lastSlash >= 0
        ? normalizedPresentationPath.slice(lastSlash + 1)
        : normalizedPresentationPath
      const presentationRelsPath = presentationDir
        ? `${presentationDir}/_rels/${presentationFileName}.rels`
        : `_rels/${presentationFileName}.rels`

      const presentationEntry = findZipEntry(zip, entryByLowerPath, normalizedPresentationPath)
      const relationshipsEntry = findZipEntry(zip, entryByLowerPath, presentationRelsPath)
      if (!presentationEntry || !relationshipsEntry) {
        sourceInput = null
        return null
      }

      const [presentationXml, relationshipsXml] = await Promise.all([
        presentationEntry.async('string'),
        relationshipsEntry.async('string'),
      ])
      if (disposed) return null

      const presentationDocument = parser.parseFromString(presentationXml, 'application/xml')
      const relationshipsDocument = parser.parseFromString(relationshipsXml, 'application/xml')
      if (presentationDocument.querySelector('parsererror') || relationshipsDocument.querySelector('parsererror')) {
        sourceInput = null
        return null
      }

      const relationshipTargets = new Map<string, string>()
      for (const relationship of allElements(relationshipsDocument).filter(
        (element) => element.localName === 'Relationship',
      )) {
        if ((relationship.getAttribute('TargetMode') ?? '').toLowerCase() === 'external') {
          continue
        }
        const id = relationship.getAttribute('Id')
        const target = relationship.getAttribute('Target')
        if (id && target) {
          const normalizedTarget = normalizeZipPath(presentationDir, target)
          if (normalizedTarget) relationshipTargets.set(id, normalizedTarget)
        }
      }

      const presentationElements = allElements(presentationDocument)
      const hasSlideIdList = presentationElements.some(
        (element) => element.localName === 'sldIdLst' || element.localName === 'sldId',
      )

      let paths: string[]
      if (hasSlideIdList) {
        paths = presentationElements
          .filter((element) => element.localName === 'sldId')
          .map((element) => {
            const relationshipId = getSlideRelationshipId(element, relationshipTargets)
            return relationshipId ? (relationshipTargets.get(relationshipId) ?? '') : ''
          })
      } else {
        const slidesPrefix = `${presentationDir ? `${presentationDir}/` : ''}slides/`.toLowerCase()
        paths = Array.from(entryByLowerPath.entries())
          .filter(([lowerPath]) => {
            if (!lowerPath.startsWith(slidesPrefix)) return false
            return /^slide\d+\.xml$/i.test(lowerPath.slice(slidesPrefix.length))
          })
          .map(([, entry]) => entry.name)
          .sort((left, right) => {
            const leftNumber = Number(left.match(/slide(\d+)\.xml$/i)?.[1] ?? 0)
            const rightNumber = Number(right.match(/slide(\d+)\.xml$/i)?.[1] ?? 0)
            return leftNumber - rightNumber
          })
      }

      if (disposed) return null
      openedZip = {
        zip,
        entryByLowerPath,
        slidePaths: paths.slice(0, MAX_PPTX_SLIDES),
      }
      sourceInput = null
      return openedZip
    })().catch((error) => {
      if (disposed) return null
      openPromise = null
      throw error
    })

    return openPromise
  }

  return {
    async readSlideXml(slideIndex: number): Promise<string> {
      if (disposed || !Number.isInteger(slideIndex) || slideIndex < 0 || slideIndex >= MAX_PPTX_SLIDES) {
        return ''
      }
      const opened = await ensureOpen()
      if (disposed || !opened) return ''
      const slidePath = opened.slidePaths[slideIndex]
      if (!slidePath) return ''
      const entry = findZipEntry(opened.zip, opened.entryByLowerPath, slidePath)
      if (!entry) return ''
      const text = await entry.async('string')
      if (disposed) return ''
      return text.length > MAX_SLIDE_XML_BYTES ? '' : text
    },

    async readSlideXmlBatch(slideIndexes?: readonly number[]): Promise<string[]> {
      if (disposed) return []
      const opened = await ensureOpen()
      if (disposed || !opened) return []
      const requested = slideIndexes ? new Set(slideIndexes) : null
      return boundedMap(opened.slidePaths, ZIP_EXTRACT_CONCURRENCY, async (slidePath, index) => {
        if (disposed || !slidePath || (requested && !requested.has(index))) return ''
        const entry = findZipEntry(opened.zip, opened.entryByLowerPath, slidePath)
        if (!entry) return ''
        const text = await entry.async('string')
        if (disposed) return ''
        return text.length > MAX_SLIDE_XML_BYTES ? '' : text
      })
    },

    dispose(): void {
      disposed = true
      sourceInput = null
      openedZip = null
      openPromise = null
    },
  }
}

export async function extractPresentationSlideXml(
  input: ArrayBuffer,
  slideIndexes?: readonly number[],
): Promise<string[]> {
  const reader = createPptxZipXmlReader(input)
  try {
    return await reader.readSlideXmlBatch(slideIndexes)
  } finally {
    reader.dispose()
  }
}

const ANIMATION_CLASSES = [
  'presentation-animation-target--pending',
  'presentation-animation-target--entrance',
  'presentation-animation-target--emphasis',
  'presentation-animation-target--exit',
  'presentation-animation-target--already-exited',
]

function allElements(documentNode: Document): Element[] {
  return Array.from(documentNode.getElementsByTagName('*'))
}

function descendantsByLocalName(element: Element, localName: string): Element[] {
  return Array.from(element.getElementsByTagName('*')).filter(
    (candidate) => candidate.localName === localName,
  )
}

function parseAnimationKind(value: string | null): PresentationAnimationKind | null {
  if (value === 'entr') return 'entrance'
  if (value === 'emph') return 'emphasis'
  if (value === 'exit') return 'exit'
  return null
}

function parseTransition(elements: Element[]): PresentationTransition {
  const transition = elements.find((element) => element.localName === 'transition')
  const speed = transition?.getAttribute('spd')
  const durationMs = speed === 'slow' ? 520 : speed === 'fast' ? 220 : 340
  const childName = transition
    ? Array.from(transition.children).find((element) => element.localName !== 'sndAc')?.localName
    : undefined
  const kind: PresentationTransitionKind = childName === 'push'
    ? 'push'
    : childName === 'wipe'
      ? 'wipe'
      : childName === 'split'
        ? 'split'
        : childName === 'cover'
          ? 'cover'
          : childName === 'uncover'
            ? 'uncover'
            : 'fade'
  return { kind, durationMs }
}

export function parsePresentationSlideMotion(sourceXml?: string): PresentationSlideMotion {
  if (!sourceXml || typeof DOMParser === 'undefined') {
    return { steps: [], transition: { kind: 'fade', durationMs: 340 } }
  }

  const documentNode = new DOMParser().parseFromString(sourceXml, 'application/xml')
  if (documentNode.querySelector('parsererror')) {
    return { steps: [], transition: { kind: 'fade', durationMs: 340 } }
  }

  const elements = allElements(documentNode)
  const steps: PresentationAnimationStep[] = []
  let currentStep: PresentationAnimationStep | null = null
  const seen = new Set<string>()

  for (const timeNode of elements.filter((element) => element.localName === 'cTn')) {
    const kind = parseAnimationKind(timeNode.getAttribute('presetClass'))
    if (!kind) continue
    const targets = descendantsByLocalName(timeNode, 'spTgt')
      .map((target) => target.getAttribute('spid')?.trim() ?? '')
      .filter(Boolean)
    if (targets.length === 0) continue

    const nodeType = timeNode.getAttribute('nodeType')
    if (!currentStep || nodeType === 'clickEffect') {
      currentStep = { actions: [] }
      steps.push(currentStep)
    }
    for (const nodeId of targets) {
      const key = `${steps.length - 1}:${nodeId}:${kind}`
      if (seen.has(key)) continue
      seen.add(key)
      currentStep.actions.push({ nodeId, kind })
    }
  }

  return {
    steps: steps.filter((step) => step.actions.length > 0),
    transition: parseTransition(elements),
  }
}

function isElementNode(node: unknown, ownerDocument?: Document | null): node is Element {
  if (!node || typeof node !== 'object') return false
  if (typeof Element !== 'undefined' && node instanceof Element) return true
  const ViewElement = ownerDocument?.defaultView?.Element
  return Boolean(ViewElement && node instanceof ViewElement)
}

function isStylableElement(target: Element): target is HTMLElement | SVGElement {
  if (typeof HTMLElement !== 'undefined' && target instanceof HTMLElement) return true
  if (typeof SVGElement !== 'undefined' && target instanceof SVGElement) return true
  const view = target.ownerDocument?.defaultView
  return Boolean(
    (view?.HTMLElement && target instanceof view.HTMLElement)
    || (view?.SVGElement && target instanceof view.SVGElement),
  )
}

function clearAnimationClasses(slideElement: HTMLElement | null): void {
  if (!slideElement) return
  const targets = slideElement.querySelectorAll<Element>('[data-presentation-node-id]')
  for (const target of targets) {
    target.classList.remove(...ANIMATION_CLASSES)
    if (isStylableElement(target)) {
      target.style.removeProperty('--presentation-object-resume-delay')
    }
  }
}

function annotateSlideNodes(viewer: PptxViewer, slideIndex: number, slideElement: HTMLElement): void {
  const nodes = viewer.presentationData?.slides[slideIndex]?.nodes ?? []
  if (nodes.length === 0) return
  const children = Array.from(slideElement.children)

  // F13: this renderer version exposes no node-id -> element map, so the
  // old "last N children" guess mislabeled every element if the renderer
  // inserted extra decorations or skipped an unrenderable node. Leading
  // children may be the renderer's known background decorations (gradient
  // SVG, picture div); strip those, then require the remaining elements to
  // line up 1:1 with the slide nodes. Any other mismatch skips annotation,
  // so animations can never attach to wrong elements.
  const isBackgroundDecoration = (element: Element): boolean =>
    element.hasAttribute('data-pptx-background-gradient')
    || element.hasAttribute('data-pptx-background-image')
  let firstNodeChild = 0
  while (firstNodeChild < children.length && isBackgroundDecoration(children[firstNodeChild])) {
    firstNodeChild += 1
  }
  const nodeElements = children.slice(firstNodeChild)
  if (nodeElements.length !== nodes.length) return

  nodes.forEach((node, index) => {
    const element = nodeElements[index]
    if (isElementNode(element, slideElement.ownerDocument)) {
      element.setAttribute('data-presentation-node-id', String(node.id))
    }
  })
}

export function preparePresentationAnimations(
  viewer: PptxViewer,
  slideIndex: number,
  slideElement: HTMLElement | null,
  active: boolean,
  sourceXml?: string,
): PresentationAnimationRuntime {
  if (slideElement) annotateSlideNodes(viewer, slideIndex, slideElement)
  clearAnimationClasses(slideElement)
  const motion = parsePresentationSlideMotion(
    sourceXml ?? viewer.presentationData?.slides[slideIndex]?.sourceXml,
  )

  if (active && slideElement) {
    const firstKindByNodeId = new Map<string, PresentationAnimationKind>()
    for (const step of motion.steps) {
      for (const action of step.actions) {
        if (!firstKindByNodeId.has(action.nodeId)) {
          firstKindByNodeId.set(action.nodeId, action.kind)
        }
      }
    }
    for (const [nodeId, firstKind] of firstKindByNodeId) {
      if (firstKind !== 'entrance') continue
      slideElement
        .querySelector<Element>(`[data-presentation-node-id="${CSS.escape(nodeId)}"]`)
        ?.classList.add('presentation-animation-target--pending')
    }
  }

  return { slideIndex, steps: motion.steps, nextStep: 0, slideElement }
}

export function runNextPresentationAnimation(runtime: PresentationAnimationRuntime): boolean {
  const step = runtime.steps[runtime.nextStep]
  if (!step || !runtime.slideElement) return false
  runtime.nextStep += 1

  for (const action of step.actions) {
    const target = runtime.slideElement.querySelector<Element>(
      `[data-presentation-node-id="${CSS.escape(action.nodeId)}"]`,
    )
    if (!target) continue
    target.classList.remove(...ANIMATION_CLASSES)
    if (isStylableElement(target)) {
      target.style.removeProperty('--presentation-object-resume-delay')
    }
    void target.getBoundingClientRect()
    target.classList.add(`presentation-animation-target--${action.kind}`)
  }
  return true
}

/** Restore completed steps on a replacement DOM slide without replaying its entrance animation. */
function restoreCompletedSteps(runtime: PresentationAnimationRuntime, count: number): void {
  if (!runtime.slideElement) return
  runtime.nextStep = Math.min(count, runtime.steps.length)
  for (const step of runtime.steps.slice(0, runtime.nextStep)) {
    for (const action of step.actions) {
      const target = runtime.slideElement.querySelector<Element>(
        `[data-presentation-node-id="${CSS.escape(action.nodeId)}"]`,
      )
      if (!target) continue
      target.classList.remove(...ANIMATION_CLASSES)
      if (action.kind === 'exit') target.classList.add('presentation-animation-target--already-exited')
    }
  }
}

interface ActiveObjectMotion { kind: PresentationAnimationKind; started: number; duration: number }

function animationTarget(runtime: PresentationAnimationRuntime, id: string): Element | undefined {
  return runtime.slideElement?.querySelector<Element>(`[data-presentation-node-id="${CSS.escape(id)}"]`) ?? undefined
}

/** Use the actual CSS duration, including user motion overrides; no second table of durations. */
function animationDurationMs(target: Element): number {
  const value = target.ownerDocument.defaultView?.getComputedStyle(target).animationDuration ?? ''
  const duration = Number.parseFloat(value)
  if (!Number.isFinite(duration)) return 0
  return value.endsWith('ms') ? duration : duration * 1000
}

/** Fullscreen notifications and renderer repaint may both prepare one physical slide. */
export class PresentationMotionController {
  private viewer: PptxViewer | null = null
  private runtime: PresentationAnimationRuntime | null = null
  private active = false
  private source: string | undefined
  private children: Element[] = []
  private running = new Map<string, ActiveObjectMotion>()

  constructor(private readonly clock: () => number = () => performance.now()) {}

  private restoreRunning(runtime: PresentationAnimationRuntime) {
    const now = this.clock()
    for (const [id, motion] of this.running) {
      const elapsed = Math.max(0, now - motion.started)
      if (elapsed >= motion.duration) { this.running.delete(id); continue }
      const target = animationTarget(runtime, id)
      if (!target) continue
      target.classList.remove(...ANIMATION_CLASSES)
      if (isStylableElement(target)) {
        target.style.setProperty('--presentation-object-resume-delay', `${-elapsed}ms`)
      }
      target.classList.add(`presentation-animation-target--${motion.kind}`)
    }
  }

  prepare(viewer: PptxViewer, index: number, element: HTMLElement | null, active: boolean, source?: string, repainted = false) {
    const xml = source || viewer.presentationData?.slides[index]?.sourceXml
    const old = this.runtime
    const sameSlide = old && this.viewer === viewer && old.slideIndex === index && this.active === active
    if (sameSlide && !element) return
    if (sameSlide && old.slideElement === element && this.source === xml) {
      if (!repainted || (element && element.childElementCount === this.children.length
        && this.children.every((child, position) => element.children[position] === child))) return
    }
    const completed = sameSlide && active ? old.nextStep : 0
    clearPresentationAnimations(old)
    this.runtime = preparePresentationAnimations(viewer, index, element, active, xml)
    if (completed) {
      restoreCompletedSteps(this.runtime, completed)
      this.restoreRunning(this.runtime)
    } else {
      this.running.clear()
    }
    this.children = element ? Array.from(element.children) : []
    this.viewer = viewer
    this.source = xml
    this.active = active
  }

  advance(): boolean {
    const runtime = this.runtime
    if (!runtime) return false
    const step = runtime.steps[runtime.nextStep]
    if (!step || !runNextPresentationAnimation(runtime)) return false
    const started = this.clock()
    for (const action of step.actions) {
      const target = animationTarget(runtime, action.nodeId)
      const duration = target ? animationDurationMs(target) : 0
      if (duration > 0) this.running.set(action.nodeId, { kind: action.kind, started, duration })
      else this.running.delete(action.nodeId)
    }
    return true
  }

  clear(): void {
    clearPresentationAnimations(this.runtime)
    this.viewer = null
    this.running.clear()
    this.children = []
    this.runtime = null
    this.source = undefined
    this.active = false
  }
}

export function clearPresentationAnimations(runtime: PresentationAnimationRuntime | null): void {
  clearAnimationClasses(runtime?.slideElement ?? null)
}

export function getPresentationTransition(
  viewer: PptxViewer,
  slideIndex: number,
  sourceXml?: string,
): PresentationTransition {
  return parsePresentationSlideMotion(
    sourceXml ?? viewer.presentationData?.slides[slideIndex]?.sourceXml,
  ).transition
}
