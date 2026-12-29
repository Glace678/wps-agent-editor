export type PrintPageUnit = 'px' | 'pt' | 'mm' | 'cm' | 'in'

export interface PrintPageSizeTarget {
  element: HTMLElement
  width: number
  height: number
}

export interface SavedPageRuleAssignment {
  element: HTMLElement
  previousValue: string
  previousPriority: string
}

export interface InjectDynamicPageRulesOptions {
  items: readonly PrintPageSizeTarget[]
  unit: PrintPageUnit
  styleAttr: string
  namedPagePrefix: string
}

export interface DynamicPageRulesHandle {
  styleEl: HTMLStyleElement | null
  pageAssignments: SavedPageRuleAssignment[]
  cleanup: () => void
}

/**
 * Round up to 0.01 in the target CSS unit so sub-pixel/sub-point truncation
 * in browser print layout never overflows a page onto an extra blank sheet.
 */
export function roundPageDimension(value: number): number {
  return Math.ceil(value * 100) / 100
}

export function isPrintMediaActive(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('print').matches
  } catch {
    return false
  }
}

export function cleanupDynamicPageRules(
  styleEl: HTMLStyleElement | null,
  pageAssignments: readonly SavedPageRuleAssignment[],
): void {
  for (const { element, previousValue, previousPriority } of pageAssignments) {
    if (previousValue) {
      element.style.setProperty('page', previousValue, previousPriority)
    } else {
      element.style.removeProperty('page')
    }
  }
  styleEl?.remove()
}

/**
 * Group page elements into rounded dimension buckets, emit one default `@page`
 * rule for the most frequent bucket (tie-broken by first appearance), emit
 * named `@page` rules with `margin: 0` for every other bucket, bind non-default
 * elements via the CSS `page` property, and mount the `<style>` element in
 * `document.head` (falling back to `document.documentElement`).
 *
 * Engine note (macOS WKWebView / WebKit): WebKit ignores named `@page` rules
 * (`@page <name>`) and only honors the unnamed default `@page` rule. Writing
 * the dominant orientation/size into the default `@page` rule keeps single-
 * orientation documents and the majority pages of mixed-orientation Word/PDF
 * documents accurate on macOS; switching page orientation across individual
 * pages within a single mixed-orientation print job remains a native WKWebView
 * engine limitation.
 */
export function injectDynamicPageRules(options: InjectDynamicPageRulesOptions): DynamicPageRulesHandle {
  const { items, unit, styleAttr, namedPagePrefix } = options
  if (typeof document === 'undefined' || items.length === 0) {
    return { styleEl: null, pageAssignments: [], cleanup: () => undefined }
  }

  interface SizeBucket {
    key: string
    width: number
    height: number
    elements: HTMLElement[]
  }

  const buckets = new Map<string, SizeBucket>()
  for (const item of items) {
    if (
      !Number.isFinite(item.width)
      || !Number.isFinite(item.height)
      || item.width <= 0
      || item.height <= 0
    ) {
      continue
    }
    const width = roundPageDimension(item.width)
    const height = roundPageDimension(item.height)
    const key = `${width}x${height}`
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { key, width, height, elements: [] }
      buckets.set(key, bucket)
    }
    bucket.elements.push(item.element)
  }

  if (buckets.size === 0) {
    return { styleEl: null, pageAssignments: [], cleanup: () => undefined }
  }

  let defaultBucket: SizeBucket | null = null
  for (const bucket of buckets.values()) {
    if (!defaultBucket || bucket.elements.length > defaultBucket.elements.length) {
      defaultBucket = bucket
    }
  }
  if (!defaultBucket) {
    return { styleEl: null, pageAssignments: [], cleanup: () => undefined }
  }

  const rules: string[] = [
    `@page { size: ${defaultBucket.width}${unit} ${defaultBucket.height}${unit}; margin: 0; }`,
  ]
  const pageAssignments: SavedPageRuleAssignment[] = []
  let namedIndex = 0

  for (const bucket of buckets.values()) {
    if (bucket.key === defaultBucket.key) continue
    namedIndex += 1
    const pageName = `${namedPagePrefix}${namedIndex}`
    rules.push(`@page ${pageName} { size: ${bucket.width}${unit} ${bucket.height}${unit}; margin: 0; }`)
    for (const element of bucket.elements) {
      pageAssignments.push({
        element,
        previousValue: element.style.getPropertyValue('page'),
        previousPriority: element.style.getPropertyPriority('page'),
      })
      element.style.setProperty('page', pageName)
    }
  }

  const styleEl = document.createElement('style')
  styleEl.setAttribute(styleAttr, 'true')
  styleEl.textContent = rules.join('\n')
  const host = document.head ?? document.documentElement
  host?.appendChild(styleEl)

  let cleanedUp = false
  const cleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    cleanupDynamicPageRules(styleEl, pageAssignments)
  }

  return { styleEl, pageAssignments, cleanup }
}
