import type { LanguageCode } from '../lib/i18n'
import { ensureImeCompositionTracking, isImeComposing } from '@/lib/ime'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'
import { isSymbolFontFamily, type SystemFontFace } from './utils/system-fonts'
import {
  buildFontSearchTerms,
  normalizeFontSearchText,
} from './utils/font-search'
import { observeDocumentMutations } from './dom-observer'

export interface WordFontPickerSearchOptions {
  language: LanguageCode
  fontFaces: readonly SystemFontFace[]
  placeholder: string
  emptyMessage: string
}

type OptionTermsCache = WeakMap<HTMLElement, { label: string; terms: string[] }>

interface DecoratedFontPickerController {
  syncOptions: () => void
}

function getFontOptions(popup: HTMLElement): HTMLElement[] {
  return [...popup.querySelectorAll<HTMLElement>('.sd-font-combobox__option')]
}

function buildNormalizedTermsByFamily(
  fontFaces: readonly SystemFontFace[],
): Map<string, string[]> {
  const rawTermsByFamily = buildFontSearchTerms(fontFaces)
  const normalizedTermsByFamily = new Map<string, string[]>()
  for (const [key, terms] of rawTermsByFamily) {
    const normalized = new Set<string>()
    for (const term of terms) {
      const normalizedTerm = normalizeFontSearchText(term)
      if (normalizedTerm) normalized.add(normalizedTerm)
    }
    normalizedTermsByFamily.set(key, [...normalized])
  }
  return normalizedTermsByFamily
}

function getCachedOptionTerms(
  option: HTMLElement,
  normalizedTermsByFamily: Map<string, string[]>,
  optionTermsCache: OptionTermsCache,
): string[] {
  const label = option.textContent?.trim() || ''
  const cached = optionTermsCache.get(option)
  if (cached && cached.label === label) return cached.terms

  const normalizedLabel = normalizeFontSearchText(label)
  const familyTerms = normalizedTermsByFamily.get(normalizedLabel) || []
  const terms = normalizedLabel && !familyTerms.includes(normalizedLabel)
    ? [normalizedLabel, ...familyTerms]
    : [...familyTerms]
  optionTermsCache.set(option, { label, terms })
  return terms
}

function prepareFontOption(
  option: HTMLElement,
  normalizedTermsByFamily: Map<string, string[]>,
  optionTermsCache: OptionTermsCache,
): void {
  option.classList.toggle(
    'word-font-picker-symbol-label',
    isSymbolFontFamily(option.textContent?.trim() || ''),
  )
  getCachedOptionTerms(option, normalizedTermsByFamily, optionTermsCache)
}

function setActiveOption(
  options: HTMLElement[],
  active: HTMLElement | null,
  scrollIntoView = false,
): void {
  for (const option of options) {
    option.classList.toggle('word-font-picker-option-active', option === active)
  }
  if (scrollIntoView) active?.scrollIntoView({ block: 'nearest' })
}

function dispatchOptionSelection(option: HTMLElement): void {
  option.dispatchEvent(new MouseEvent('mousedown', {
    bubbles: true,
    cancelable: true,
    view: window,
  }))
}

function closeFontPicker(): void {
  const caret = document.querySelector<HTMLElement>(
    '.sd-font-combobox[data-item="btn-fontFamily"] .sd-font-combobox__caret',
  )
  caret?.dispatchEvent(new MouseEvent('mousedown', {
    bubbles: true,
    cancelable: true,
    view: window,
  }))
}

function scheduleProseMirrorFocus(): void {
  const restore = () => {
    if (hasOpenModalDialog()) return
    const editor = document.querySelector<HTMLElement>('.word-editor-panel .ProseMirror')
      ?? document.querySelector<HTMLElement>('.ProseMirror')
    if (editor?.isConnected) {
      editor.focus({ preventScroll: true })
    }
  }
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(restore)
  } else {
    queueMicrotask(restore)
  }
}

function sizePickerForSearch(popup: HTMLElement, placeholder: string): void {
  // The SuperDoc popup normally sizes itself from the compact toolbar control.
  // Give the new field enough room for the translated hint, while respecting
  // the viewport on narrow windows.
  const estimatedWidth = Math.max(220, placeholder.length * 8 + 42)
  const viewportWidth = Math.max(220, window.innerWidth - 16)
  popup.style.minWidth = `${Math.min(viewportWidth, estimatedWidth)}px`
}

function decorateFontPicker(
  popup: HTMLElement,
  options: WordFontPickerSearchOptions,
  normalizedTermsByFamily: Map<string, string[]>,
  optionTermsCache: OptionTermsCache,
): DecoratedFontPickerController | null {
  if (popup.dataset.wordFontSearchReady === 'true') return null
  const fontCombobox = document.querySelector<HTMLElement>(
    '.sd-font-combobox[data-item="btn-fontFamily"]',
  )
  if (!fontCombobox) return null

  let fontOptions = getFontOptions(popup)
  if (fontOptions.length === 0) return null

  for (const option of fontOptions) {
    prepareFontOption(option, normalizedTermsByFamily, optionTermsCache)
  }

  popup.dataset.wordFontSearchReady = 'true'
  popup.classList.add('word-font-picker-listbox')
  sizePickerForSearch(popup, options.placeholder)

  const header = document.createElement('div')
  header.className = 'word-font-picker-search'

  const input = document.createElement('input')
  input.className = 'word-font-picker-search-input'
  input.type = 'text'
  input.inputMode = 'search'
  input.autocomplete = 'off'
  input.spellcheck = false
  input.placeholder = options.placeholder
  input.title = options.placeholder
  input.dir = options.language === 'ar' ? 'rtl' : 'ltr'
  input.setAttribute('role', 'combobox')
  input.setAttribute('aria-autocomplete', 'list')
  input.setAttribute('aria-expanded', 'true')
  input.setAttribute('aria-label', options.placeholder)
  input.setAttribute('data-testid', 'word-font-search')
  header.append(input)

  const empty = document.createElement('div')
  empty.className = 'word-font-picker-empty'
  empty.hidden = true
  empty.textContent = options.emptyMessage

  // SuperDoc renders this list in a body portal. Insert the search control
  // directly in the listbox so it follows the same popup positioning logic.
  popup.insertBefore(header, fontOptions[0])
  popup.append(empty)

  let activeOption: HTMLElement | null = popup.querySelector<HTMLElement>('.sd-selected')
    || fontOptions[0]

  const visibleOptions = () => fontOptions.filter((option) => !option.hidden)
  const filterOptions = () => {
    const query = normalizeFontSearchText(input.value)
    const visible: HTMLElement[] = []
    for (const option of fontOptions) {
      const matches = !query || getCachedOptionTerms(
        option,
        normalizedTermsByFamily,
        optionTermsCache,
      ).some((term) => term.includes(query))
      option.hidden = !matches
      option.setAttribute('aria-hidden', String(!matches))
      if (matches) visible.push(option)
    }

    if (!activeOption || activeOption.hidden || !fontOptions.includes(activeOption)) {
      activeOption = visible[0] || null
    }
    setActiveOption(fontOptions, activeOption)
    empty.hidden = query.length === 0 || visible.length > 0
  }

  const syncOptions = () => {
    const nextOptions = getFontOptions(popup)
    if (
      nextOptions.length === fontOptions.length
      && nextOptions.every((option, index) => option === fontOptions[index])
    ) {
      return
    }

    const previousOptions = new Set(fontOptions)
    for (const option of nextOptions) {
      if (!previousOptions.has(option)) {
        prepareFontOption(option, normalizedTermsByFamily, optionTermsCache)
      }
    }

    fontOptions = nextOptions
    if (empty.parentElement !== popup || popup.lastElementChild !== empty) {
      popup.append(empty)
    }
    filterOptions()
  }

  const moveActive = (direction: 1 | -1) => {
    const visible = visibleOptions()
    if (!visible.length) return
    const currentIndex = activeOption ? visible.indexOf(activeOption) : -1
    const nextIndex = currentIndex < 0
      ? direction === 1 ? 0 : visible.length - 1
      : (currentIndex + direction + visible.length) % visible.length
    activeOption = visible[nextIndex]
    setActiveOption(fontOptions, activeOption, true)
  }

  const applyActive = () => {
    const target = activeOption && !activeOption.hidden && fontOptions.includes(activeOption)
      ? activeOption
      : visibleOptions()[0]
    if (target) dispatchOptionSelection(target)
  }

  const stopInputEvent = (event: Event) => event.stopPropagation()
  ensureImeCompositionTracking(popup.ownerDocument)
  input.addEventListener('input', (event) => {
    event.stopPropagation()
    filterOptions()
  })
  input.addEventListener('beforeinput', stopInputEvent)
  input.addEventListener('change', stopInputEvent)
  input.addEventListener('compositionstart', stopInputEvent)
  input.addEventListener('compositionupdate', stopInputEvent)
  input.addEventListener('compositionend', stopInputEvent)
  input.addEventListener('keydown', (event) => {
    event.stopPropagation()
    if (isImeComposing(event, { includeTab: true })) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveActive(event.key === 'ArrowDown' ? 1 : -1)
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      applyActive()
      input.blur()
      scheduleProseMirrorFocus()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      closeFontPicker()
      input.blur()
      scheduleProseMirrorFocus()
    }
  })
  input.addEventListener('keyup', stopInputEvent)
  input.addEventListener('keypress', stopInputEvent)

  filterOptions()
  requestAnimationFrame(() => {
    if (popup.isConnected) input.focus({ preventScroll: true })
  })

  return { syncOptions }
}

export function installWordFontPickerSearch(
  options: WordFontPickerSearchOptions,
): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}

  const normalizedTermsByFamily = buildNormalizedTermsByFamily(options.fontFaces)
  const optionTermsCache: OptionTermsCache = new WeakMap()
  // Only popups THIS instance decorated, so disposing one install does not wipe
  // another instance's search UI.
  const decoratedControllers = new Map<HTMLElement, DecoratedFontPickerController>()
  const scan = () => {
    for (const popup of decoratedControllers.keys()) {
      if (!popup.isConnected) decoratedControllers.delete(popup)
    }
    document.querySelectorAll<HTMLElement>('.sd-font-combobox__listbox').forEach((popup) => {
      const existingController = decoratedControllers.get(popup)
      if (existingController) {
        existingController.syncOptions()
        return
      }
      if (popup.dataset.wordFontSearchReady === 'true') return
      const controller = decorateFontPicker(
        popup,
        options,
        normalizedTermsByFamily,
        optionTermsCache,
      )
      if (controller) {
        decoratedControllers.set(popup, controller)
      }
    })
  }

  const disposeObserver = observeDocumentMutations(scan)
  return () => {
    disposeObserver()
    for (const popup of decoratedControllers.keys()) {
      // Restore every filter/state we applied so a reused popup shows all fonts.
      for (const option of getFontOptions(popup)) {
        option.hidden = false
        option.removeAttribute('aria-hidden')
        option.classList.remove('word-font-picker-option-active', 'word-font-picker-symbol-label')
      }
      popup.querySelector<HTMLElement>(':scope > .word-font-picker-search')?.remove()
      popup.querySelector<HTMLElement>(':scope > .word-font-picker-empty')?.remove()
      popup.style.minWidth = ''
      popup.classList.remove('word-font-picker-listbox')
      delete popup.dataset.wordFontSearchReady
    }
    decoratedControllers.clear()
  }
}
