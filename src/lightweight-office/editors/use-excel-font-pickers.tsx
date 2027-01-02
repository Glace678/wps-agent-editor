import { useEffect } from 'react'
import type { WorkbookInstance } from '@fortune-sheet/react'
import type { Sheet } from '@fortune-sheet/core'
import { useTranslation } from '@/lib/i18n/runtime'
import { isImeComposing } from '@/lib/ime'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'
import { normalizeSystemFontFamilyName, type SystemFontFace } from '../utils/system-fonts'
import { buildFontSearchTerms, normalizeFontSearchText } from '../utils/font-search'
import { mountExcelCircularColorPicker, unmountExcelCircularColorPicker } from '../components/ExcelCircularColorPicker'
import { EXCEL_FONT_SIZE_LABEL_RE } from '../utils/excel-picker-labels'
import { EXCEL_FONT_SIZE_MAX, EXCEL_FONT_SIZE_MIN, getExcelPickerCopyForPicker } from '../utils/excel-picker-copy'
import { getExcelToolbarPickerKindForPicker } from '../utils/excel-picker-kind'
import { collectSystemFontDisplayNames, fitExcelToolbarPickerWidth, orderExcelFontPickerOptions } from '../utils/excel-picker-width'
import { getExcelSheet, isExcelBgColorCombo, isExcelColorCombo, isExcelFontColorCombo, scheduleExcelCanvasRefresh } from '../utils/excel-color'
import { CHINESE_FONT_SIZES, EXCEL_NUMERIC_FONT_SIZES, parseChineseOrNumericFontSize } from '../utils/chinese-font-sizes'

function normalizeExcelPickerSearchText(value: string) {
  return normalizeFontSearchText(value)
}

function parseExcelFontSizeForPicker(value: string): number | null {
  return parseChineseOrNumericFontSize(value, EXCEL_FONT_SIZE_MIN, EXCEL_FONT_SIZE_MAX)
}

interface ExcelFontPickersOptions {
  shellRef: React.RefObject<HTMLDivElement>
  fontLibraryReady: boolean
  sheets: Sheet[]|null
  fontFaces: SystemFontFace[]
  workbookRef: React.MutableRefObject<(WorkbookInstance & {
    setToolbarWidth?: (width: number | null) => void
    syncViewportSize?: (forceRedraw?: boolean) => void
  }) | null>
  language: string
  t: ReturnType<typeof useTranslation>['t']
}

export function useExcelFontPickers({
    shellRef, fontLibraryReady, sheets, fontFaces, workbookRef, language, t
}: ExcelFontPickersOptions) {
  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !fontLibraryReady || !sheets) return

    // Shared with the Word picker: family/display names + pinyin aliases.
    const fontSearchTerms = buildFontSearchTerms(fontFaces)

    // Scanned system-font inventory drives font-picker width (longest name).
    const systemFontDisplayNames = collectSystemFontDisplayNames(fontFaces)

    const applyCellAttributeToSelection = (
      api: WorkbookInstance & {
        setToolbarWidth?: (width: number | null) => void
        syncViewportSize?: (forceRedraw?: boolean) => void
      },
      attribute: 'ff' | 'fs',
      value: string | number,
      selection: NonNullable<ReturnType<WorkbookInstance['getSelection']>>,
    ) => {
      const sheetData = getExcelSheet(api)?.data
      const calls: Parameters<WorkbookInstance['batchCallApis']>[0] = [{
        name: 'setCellFormatByRange',
        args: [attribute, value, selection],
      }]
      for (const range of selection) {
        for (let row = range.row[0]; row <= range.row[1]; row += 1) {
          const rowData = sheetData?.[row]
          if (!rowData) continue
          for (let column = range.column[0]; column <= range.column[1]; column += 1) {
            const ct = rowData[column]?.ct
            if (ct?.t !== 'inlineStr' || !Array.isArray(ct.s)) continue
            calls.push({
              name: 'setCellFormat',
              args: [row, column, 'ct', {
                ...ct,
                fa: ct.fa || 'General',
                s: ct.s.map((run: unknown) => (
                  run && typeof run === 'object' ? { ...run, [attribute]: value } : run
                )),
              }],
            })
          }
        }
      }
      api.batchCallApis(calls)
      scheduleExcelCanvasRefresh(api)
    }

    const mountedColorPickers = new Set<HTMLElement>()
    const decoratedPopupCleanups = new Map<HTMLElement, () => void>()
    let activeInlineEditCleanup: (() => void) | null = null

    const decoratePicker = (popup: HTMLElement) => {
      if (popup.dataset.excelPickerSearchReady === 'true') return

      const kind = getExcelToolbarPickerKindForPicker(popup)
      if (!kind) return

      const container = popup.closest<HTMLElement>('.fortune-toobar-combo-container')
      const select = popup.querySelector<HTMLElement>(':scope > .fortune-toolbar-select')
        ?? popup.querySelector<HTMLElement>('.fortune-toolbar-select')
      if (!container || !select || select.parentElement !== popup) return

      if (kind === 'font') orderExcelFontPickerOptions(select, fontFaces)

      popup.dataset.excelPickerSearchReady = 'true'
      popup.dataset.excelPickerKind = kind
      popup.dataset.excelToolbarPopup = 'true'
      const controller = new AbortController()
      const { signal } = controller
      let focusFrame: number | null = null

      if (kind === 'font-size') {
        // Font size dropdown: WPS-style Chinese typography sizes (初号–八号) followed by numeric pt sizes.
        popup.dataset.excelPickerSearchReady = 'true'
        popup.dataset.excelPickerKind = 'font-size'

        popup.style.whiteSpace = 'normal'
        popup.style.minWidth = '72px'
        popup.style.width = '76px'
        popup.style.maxWidth = '88px'
        popup.style.boxSizing = 'border-box'
        popup.style.overflow = 'hidden'
        popup.tabIndex = -1
        select.style.minWidth = '100%'
        select.style.width = '100%'
        select.style.maxWidth = '100%'
        select.style.boxSizing = 'border-box'

        const buildSizeOption = (label: string, pt: number) => {
          const opt = document.createElement('div')
          opt.className = 'fortune-toolbar-select-option'
          opt.tabIndex = 0
          opt.dataset.fontSizePt = String(pt)
          const textDiv = document.createElement('div')
          textDiv.className = 'fortuen-toolbar-text'
          textDiv.textContent = label
          opt.appendChild(textDiv)
          return opt
        }

        select.innerHTML = ''
        for (const item of CHINESE_FONT_SIZES) {
          select.appendChild(buildSizeOption(item.label, item.pt))
        }
        for (const pt of EXCEL_NUMERIC_FONT_SIZES) {
          select.appendChild(buildSizeOption(String(pt), pt))
        }

        const comboText = container.querySelector<HTMLElement>('.fortune-toolbar-combo-text')
          ?.textContent?.trim() || ''
        const selectionAtOpen = workbookRef.current?.getSelection()

        const closePicker = () => {
          container.querySelector<HTMLElement>('.fortune-toolbar-combo-arrow')?.click()
        }

        const applyFontSize = (size: number) => {
          const api = workbookRef.current
          const selection = api?.getSelection() || selectionAtOpen
          if (api && selection?.length) {
            applyCellAttributeToSelection(api, 'fs', size, selection)
          }
          const textSpan = container.querySelector<HTMLElement>('.fortune-toolbar-combo-text')
          if (textSpan) textSpan.textContent = String(size)
          closePicker()
        }

        const options = Array.from(select.querySelectorAll<HTMLElement>('.fortune-toolbar-select-option'))
        let activeIndex = -1
        const setActiveIndex = (idx: number, focusOption = false) => {
          activeIndex = idx
          options.forEach((opt, i) => {
            opt.classList.toggle('excel-toolbar-picker-option-active', i === idx)
          })
          const targetOpt = options[idx]
          if (targetOpt) {
            targetOpt.scrollIntoView({ block: 'nearest' })
            if (focusOption) targetOpt.focus({ preventScroll: true })
          }
        }

        for (let i = 0; i < options.length; i += 1) {
          const option = options[i]
          const valStr = option.textContent?.trim() || ''
          const size = parseExcelFontSizeForPicker(valStr)
          const isActive = valStr === comboText || (size !== null && Number(comboText) === size)
          if (isActive && activeIndex === -1) activeIndex = i
          option.classList.toggle('excel-toolbar-picker-option-active', isActive)

          option.onclick = (e) => {
            e.stopPropagation()
            if (size !== null) {
              applyFontSize(size)
            } else {
              closePicker()
            }
          }
        }

        popup.addEventListener('keydown', (event) => {
          event.stopPropagation()
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            if (!options.length) return
            const delta = event.key === 'ArrowDown' ? 1 : -1
            const next = activeIndex < 0
              ? (delta === 1 ? 0 : options.length - 1)
              : (activeIndex + delta + options.length) % options.length
            setActiveIndex(next, true)
          } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            const target = (event.target instanceof HTMLElement && options.includes(event.target))
              ? event.target
              : options[activeIndex]
            const size = target ? parseExcelFontSizeForPicker(target.textContent?.trim() || '') : null
            if (size !== null) applyFontSize(size)
            else closePicker()
            shell.querySelector<HTMLElement>('.fortune-sheet-overlay')?.focus({ preventScroll: true })
          } else if (event.key === 'Escape') {
            event.preventDefault()
            closePicker()
            shell.querySelector<HTMLElement>('.fortune-sheet-overlay')?.focus({ preventScroll: true })
          }
        }, { signal })

        const activeOption = options[activeIndex]
        focusFrame = requestAnimationFrame(() => {
          focusFrame = null
          if (!popup.isConnected) return
          if (activeOption) {
            activeOption.scrollIntoView({ block: 'nearest' })
            activeOption.focus({ preventScroll: true })
          } else {
            popup.focus({ preventScroll: true })
          }
        })

        decoratedPopupCleanups.set(popup, () => {
          controller.abort()
          if (focusFrame !== null) {
            cancelAnimationFrame(focusFrame)
            focusFrame = null
          }
          for (const option of options) {
            option.onclick = null
          }
          delete popup.dataset.excelPickerSearchReady
          delete popup.dataset.excelPickerKind
          delete popup.dataset.excelToolbarPopup
        })
        return
      }

      const copy = getExcelPickerCopyForPicker(
        kind,
        language,
        {
          font: t('excelEditor.fontSearchPlaceholder'),
          fontSize: t('excelEditor.fontSizeSearchPlaceholder'),
          format: t('excelEditor.formatSearchPlaceholder'),
        },
      )
      const searchHeader = document.createElement('div')
      searchHeader.className = 'excel-toolbar-picker-search'

      const input = document.createElement('input')
      input.className = 'excel-toolbar-picker-search-input'
      // Use text (not search) so Chromium does not reserve a clear-button gutter
      // that shortens the field and paints a dark strip on the trailing edge.
      input.type = 'text'
      input.inputMode = 'search'
      input.autocomplete = 'off'
      input.spellcheck = false
      input.placeholder = copy.placeholder
      input.title = copy.placeholder
      input.dir = language === 'ar' ? 'rtl' : 'ltr'
      input.setAttribute('role', 'combobox')
      input.setAttribute('aria-autocomplete', 'both')
      input.setAttribute('aria-expanded', 'true')
      input.setAttribute('aria-label', copy.placeholder)
      input.setAttribute(
        'data-testid',
        kind === 'font' ? 'excel-font-search' : 'excel-format-search',
      )
      searchHeader.append(input)

      const empty = document.createElement('div')
      empty.className = 'excel-toolbar-picker-empty'
      empty.hidden = true
      // Pin search outside the scrolling option list so rows never paint through it.
      // (Sticky inside .fortune-toolbar-select still let options slide under the field.)
      popup.insertBefore(searchHeader, select)
      select.append(empty)

      // Per kind + language strategy (font / format / font-size differ).
      // Font: scanned system-font inventory; format/size: list labels only.
      fitExcelToolbarPickerWidth(
        popup,
        select,
        input,
        copy.placeholder,
        kind,
        language,
        kind === 'font' ? systemFontDisplayNames : [],
      )

      const getOptions = () => Array.from(select.children).filter(
        (child): child is HTMLElement => child instanceof HTMLElement
          && child.classList.contains('fortune-toolbar-select-option'),
      )
      const getVisibleOptions = () => getOptions().filter((option) => !option.hidden)
      const comboText = container.querySelector<HTMLElement>('.fortune-toolbar-combo-text')
        ?.textContent?.trim() || ''
      const selectionAtOpen = workbookRef.current?.getSelection()
      let activeOption: HTMLElement | null = null

      const setActiveOption = (option: HTMLElement | null, scrollIntoView = false) => {
        for (const candidate of getOptions()) {
          candidate.classList.toggle('excel-toolbar-picker-option-active', candidate === option)
        }
        activeOption = option
        if (scrollIntoView) option?.scrollIntoView({ block: 'nearest' })
      }

      const filterOptions = (resetActive = false) => {
        const query = normalizeExcelPickerSearchText(input.value)
        const visibleOptions: HTMLElement[] = []

        for (const option of getOptions()) {
          const name = option.textContent?.trim() || ''
          const searchableTerms = kind === 'font'
            ? [name, ...(fontSearchTerms.get(normalizeSystemFontFamilyName(name)) || [])]
            : [name]
          const matches = !query || searchableTerms.some(
            (term) => normalizeExcelPickerSearchText(term).includes(query),
          )
          option.hidden = !matches
          option.setAttribute('aria-hidden', String(!matches))
          if (matches) visibleOptions.push(option)
        }

        if (resetActive || !activeOption || activeOption.hidden) {
          const current = normalizeExcelPickerSearchText(comboText)
          const exact = query && kind === 'font'
            ? visibleOptions.find((option) => {
              const name = option.textContent?.trim() || ''
              const terms = [name, ...(fontSearchTerms.get(normalizeSystemFontFamilyName(name)) || [])]
              return terms.some((term) => normalizeExcelPickerSearchText(term) === query)
            })
            : undefined
          const selected = !query && current
            ? visibleOptions.find(
              (option) => normalizeExcelPickerSearchText(option.textContent?.trim() || '') === current,
            )
            : undefined
          setActiveOption(exact || selected || visibleOptions[0] || null)
        }

        const showEmpty = query.length > 0 && visibleOptions.length === 0
        empty.hidden = !showEmpty
        if (showEmpty) empty.textContent = copy.empty
      }

      const closePicker = () => {
        container.querySelector<HTMLElement>('.fortune-toolbar-combo-arrow')?.click()
      }

      const scheduleWorksheetFocus = () => {
        requestAnimationFrame(() => {
          if (hasOpenModalDialog()) return
          const overlay = shell.querySelector<HTMLElement>('.fortune-sheet-overlay')
          if (overlay?.isConnected) {
            overlay.focus({ preventScroll: true })
          }
        })
      }

      const applyCellFormat = (attribute: 'ff' | 'fs', value: string | number) => {
        const api = workbookRef.current
        const selection = api?.getSelection() || selectionAtOpen
        if (!api || !selection?.length) return false
        applyCellAttributeToSelection(api, attribute, value, selection)
        return true
      }

      const applyOption = (option: HTMLElement) => {
        const optionValue = option.textContent?.trim() || ''
        if (!optionValue) return

        if (kind === 'font') {
          if (applyCellFormat('ff', optionValue)) closePicker()
          else option.click()
          return
        }

        if (kind === 'format') {
          // Number formats are applied through Fortune's own option handler.
          option.click()
          return
        }

        const size = parseExcelFontSizeForPicker(optionValue)
        if (size !== null && applyCellFormat('fs', size)) closePicker()
        else option.click()
      }

      const applyInput = () => {
        const typedValue = input.value.trim()
        const visibleOptions = getVisibleOptions()

        if (kind === 'format') {
          if (activeOption) {
            applyOption(activeOption)
            return
          }
          if (visibleOptions[0]) applyOption(visibleOptions[0])
          return
        }

        if (activeOption) {
          applyOption(activeOption)
          return
        }
        if (visibleOptions[0]) {
          applyOption(visibleOptions[0])
          return
        }
        if (typedValue && applyCellFormat('ff', typedValue)) closePicker()
      }

      const moveActiveOption = (direction: 1 | -1) => {
        const visibleOptions = getVisibleOptions()
        if (!visibleOptions.length) return
        const currentIndex = activeOption ? visibleOptions.indexOf(activeOption) : -1
        const nextIndex = currentIndex < 0
          ? direction === 1 ? 0 : visibleOptions.length - 1
          : (currentIndex + direction + visibleOptions.length) % visibleOptions.length
        setActiveOption(visibleOptions[nextIndex], true)
      }

      input.addEventListener('input', (event) => {
        event.stopPropagation()
        filterOptions(true)
      }, { signal })
      input.addEventListener('change', (event) => event.stopPropagation(), { signal })
      input.addEventListener('beforeinput', (event) => event.stopPropagation(), { signal })
      input.addEventListener('compositionstart', (event) => event.stopPropagation(), { signal })
      input.addEventListener('compositionupdate', (event) => event.stopPropagation(), { signal })
      input.addEventListener('compositionend', (event) => event.stopPropagation(), { signal })
      input.addEventListener('keydown', (event) => {
        // Fortune's worksheet keyboard handler is attached above this popup.
        // Keep normal typing inside the editable picker instead of letting the
        // worksheet consume the key and steal focus from the input.
        event.stopPropagation()
        if (isImeComposing(event, { includeTab: true })) return

        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          event.stopPropagation()
          moveActiveOption(event.key === 'ArrowDown' ? 1 : -1)
          return
        }

        if (event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          applyInput()
          scheduleWorksheetFocus()
          return
        }

        if (event.key === 'Tab') {
          event.preventDefault()
          event.stopPropagation()
          applyInput()
          scheduleWorksheetFocus()
          return
        }

        if (event.key === 'Escape') {
          event.preventDefault()
          closePicker()
          scheduleWorksheetFocus()
        }
      }, { signal })
      input.addEventListener('keyup', (event) => event.stopPropagation(), { signal })
      input.addEventListener('keypress', (event) => event.stopPropagation(), { signal })

      filterOptions(true)
      focusFrame = requestAnimationFrame(() => {
        focusFrame = null
        if (popup.isConnected) input.focus({ preventScroll: true })
      })

      decoratedPopupCleanups.set(popup, () => {
        controller.abort()
        if (focusFrame !== null) {
          cancelAnimationFrame(focusFrame)
          focusFrame = null
        }
        searchHeader.remove()
        empty.remove()
        delete popup.dataset.excelPickerSearchReady
        delete popup.dataset.excelPickerKind
        delete popup.dataset.excelToolbarPopup
      })
    }

    const isFontSizeComboContainer = (container: HTMLElement | null): boolean => {
      if (!container) return false
      const button = container.querySelector<HTMLElement>('.fortune-toolbar-combo-button')
      const label = [button?.getAttribute('aria-label'), button?.dataset.tips]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase()
      if (EXCEL_FONT_SIZE_LABEL_RE.test(label)) return true
      const text = container.querySelector<HTMLElement>('.fortune-toolbar-combo-text')?.textContent?.trim()
      if (text && /^\d+(?:\.\d+)?$/.test(text)) return true
      return false
    }

    const startFontSizeInlineEdit = (container: HTMLElement, button: HTMLElement) => {
      const combo = button.closest<HTMLElement>('.fortune-toolbar-combo')
      const textSpan = button.querySelector<HTMLElement>('.fortune-toolbar-combo-text')
      const currentText = textSpan?.textContent?.trim() || '11'

      // Check if already editing
      let input = button.querySelector<HTMLInputElement>('.excel-font-size-toolbar-input')
      if (input && input.style.display !== 'none') {
        input.focus()
        input.select()
        return
      }

      container.dataset.excelFontSizeEditing = 'true'
      button.dataset.excelFontSizeEditing = 'true'
      if (combo) combo.dataset.excelFontSizeEditing = 'true'

      if (textSpan) textSpan.style.display = 'none'

      if (!input) {
        input = document.createElement('input')
        input.type = 'text'
        input.className = 'excel-font-size-toolbar-input'
        input.autocomplete = 'off'
        input.spellcheck = false
        input.setAttribute('aria-label', 'Font Size')
        input.setAttribute('data-testid', 'excel-font-size-toolbar-input')
        button.appendChild(input)
      }

      input.style.display = 'inline-block'
      input.dataset.excelToolbarPopup = 'true'
      input.value = currentText

      const api = workbookRef.current
      const selectionAtStart = api?.getSelection()

      let committed = false

      const commit = () => {
        if (committed) return
        committed = true

        const val = input!.value.trim()
        const size = parseExcelFontSizeForPicker(val)
        if (size !== null && api) {
          const targetSel = (selectionAtStart && selectionAtStart.length > 0)
            ? selectionAtStart
            : api.getSelection()
          if (targetSel?.length) {
            applyCellAttributeToSelection(api, 'fs', size, targetSel)
            if (textSpan) textSpan.textContent = String(size)
          }
        }
        cleanup()
      }

      const cancel = () => {
        if (committed) return
        committed = true
        cleanup()
      }

      let inlineFocusFrame: number | null = null
      const cleanup = () => {
        if (activeInlineEditCleanup === cleanup) activeInlineEditCleanup = null
        if (inlineFocusFrame !== null) {
          cancelAnimationFrame(inlineFocusFrame)
          inlineFocusFrame = null
        }
        if (input) {
          input.style.display = 'none'
          delete input.dataset.excelToolbarPopup
          input.removeEventListener('keydown', onKeyDown)
          input.removeEventListener('blur', onBlur)
          input.removeEventListener('input', onInput)
          input.remove()
        }
        if (textSpan) textSpan.style.display = ''
        delete container.dataset.excelFontSizeEditing
        delete button.dataset.excelFontSizeEditing
        if (combo) delete combo.dataset.excelFontSizeEditing
      }
      activeInlineEditCleanup?.()
      activeInlineEditCleanup = cleanup

      const onKeyDown = (e: KeyboardEvent) => {
        e.stopPropagation()
        if (isImeComposing(e, { includeTab: true })) return

        if (e.key === 'Enter') {
          e.preventDefault()
          commit()
          shell.querySelector<HTMLElement>('.fortune-sheet-overlay')?.focus({ preventScroll: true })
        } else if (e.key === 'Escape') {
          e.preventDefault()
          cancel()
          shell.querySelector<HTMLElement>('.fortune-sheet-overlay')?.focus({ preventScroll: true })
        } else if (e.key === 'Tab') {
          e.preventDefault()
          commit()
        }
      }

      const onBlur = (e: FocusEvent) => {
        if (e.relatedTarget && button.contains(e.relatedTarget as Node)) return
        commit()
      }

      const onInput = (e: Event) => {
        e.stopPropagation()
      }

      input.addEventListener('keydown', onKeyDown)
      input.addEventListener('blur', onBlur)
      input.addEventListener('input', onInput)

      inlineFocusFrame = requestAnimationFrame(() => {
        inlineFocusFrame = null
        if (input && input.isConnected) {
          input.focus({ preventScroll: true })
          input.select()
        }
      })
    }

    const handleFontSizeButtonPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (target.classList.contains('excel-font-size-toolbar-input')) return

      const button = target.closest<HTMLElement>('.fortune-toolbar-combo-button')
      if (!button) return
      const container = button.closest<HTMLElement>('.fortune-toobar-combo-container')
      if (!container || !isFontSizeComboContainer(container)) return

      event.preventDefault()
      event.stopPropagation()

      const openPopup = container.querySelector<HTMLElement>('.fortune-toolbar-combo-popup')
      if (openPopup) {
        container.querySelector<HTMLElement>('.fortune-toolbar-combo-arrow')?.click()
      }

      startFontSizeInlineEdit(container, button)
    }

    const handleFontSizeButtonClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (target.classList.contains('excel-font-size-toolbar-input')) return

      const button = target.closest<HTMLElement>('.fortune-toolbar-combo-button')
      if (!button) return
      const container = button.closest<HTMLElement>('.fortune-toobar-combo-container')
      if (!container || !isFontSizeComboContainer(container)) return

      event.preventDefault()
      event.stopPropagation()
    }

    const handleColorButtonClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (target.closest('.fortune-toolbar-combo-popup, #fortune-custom-color, #fortune-change-color')) return

      const button = target.closest<HTMLElement>('.fortune-toolbar-combo-button, .fortune-toolbar-combo')
      if (!button) return
      const container = button.closest<HTMLElement>('.fortune-toobar-combo-container')
      if (!container || !isExcelColorCombo(container)) return

      if (target.closest('.fortune-toolbar-combo-arrow')) return

      event.preventDefault()
      event.stopPropagation()

      const arrow = container.querySelector<HTMLElement>('.fortune-toolbar-combo-arrow')
      arrow?.click()
    }

    const decorateOpenPickers = () => {
      for (const [popup, cleanup] of Array.from(decoratedPopupCleanups)) {
        if (!popup.isConnected || !shell.contains(popup)) {
          cleanup()
          decoratedPopupCleanups.delete(popup)
        }
      }
      for (const tracked of Array.from(mountedColorPickers)) {
        if (!tracked.isConnected || !shell.contains(tracked)) {
          unmountExcelCircularColorPicker(tracked)
          mountedColorPickers.delete(tracked)
        }
      }
      shell.querySelectorAll<HTMLElement>('.fortune-toobar-combo-container').forEach((container) => {
        if (isExcelFontColorCombo(container)) {
          container.dataset.excelColorCombo = 'font-color'
        } else if (isExcelBgColorCombo(container)) {
          container.dataset.excelColorCombo = 'background'
        }
      })
      shell.querySelectorAll<HTMLElement>('.fortune-toolbar-combo-popup').forEach(decoratePicker)
      shell.querySelectorAll<HTMLElement>('#fortune-custom-color, #fortune-change-color').forEach((container) => {
        mountExcelCircularColorPicker(container, { language })
        mountedColorPickers.add(container)
      })
    }

    let decorationTimer: number | null = null
    const schedulePickerDecoration = () => {
      if (decorationTimer !== null) return
      decorationTimer = window.setTimeout(() => {
        decorationTimer = null
        decorateOpenPickers()
      }, 0)
    }

    const handleToolbarComboClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (!target.closest('.fortune-toolbar-combo-button, .fortune-toolbar-combo-arrow')) return
      schedulePickerDecoration()
    }

    const isPickerRelevantNode = (node: Node): boolean => {
      if (!(node instanceof Element)) return false
      return node.matches(
        '.fortune-toolbar, .fortune-toolbar-more-container, .fortune-toobar-combo-container, .fortune-toolbar-combo-popup, #fortune-custom-color, #fortune-change-color',
      )
        || Boolean(node.closest(
          '.fortune-toolbar, .fortune-toolbar-more-container, .fortune-toobar-combo-container, .fortune-toolbar-combo-popup, #fortune-custom-color, #fortune-change-color',
        ))
        || Boolean(node.querySelector(
          '.fortune-toolbar-combo-popup, .fortune-toobar-combo-container, #fortune-custom-color, #fortune-change-color',
        ))
    }
    const pickerObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (isPickerRelevantNode(record.target)) {
          schedulePickerDecoration()
          return
        }
        for (const added of record.addedNodes) {
          if (isPickerRelevantNode(added)) {
            schedulePickerDecoration()
            return
          }
        }
        for (const removed of record.removedNodes) {
          if (
            (mountedColorPickers.size > 0 || decoratedPopupCleanups.size > 0)
            && isPickerRelevantNode(removed)
          ) {
            schedulePickerDecoration()
            return
          }
        }
      }
    })
    pickerObserver.observe(shell, { childList: true, subtree: true })
    shell.addEventListener('mousedown', handleFontSizeButtonPointerDown, true)
    shell.addEventListener('click', handleFontSizeButtonClick, true)
    shell.addEventListener('click', handleColorButtonClick, true)
    shell.addEventListener('click', handleToolbarComboClick, true)
    decorateOpenPickers()

    return () => {
      pickerObserver.disconnect()
      shell.removeEventListener('mousedown', handleFontSizeButtonPointerDown, true)
      shell.removeEventListener('click', handleFontSizeButtonClick, true)
      shell.removeEventListener('click', handleColorButtonClick, true)
      shell.removeEventListener('click', handleToolbarComboClick, true)
      if (decorationTimer !== null) window.clearTimeout(decorationTimer)
      activeInlineEditCleanup?.()
      activeInlineEditCleanup = null
      for (const cleanup of decoratedPopupCleanups.values()) {
        cleanup()
      }
      decoratedPopupCleanups.clear()
      for (const tracked of mountedColorPickers) {
        unmountExcelCircularColorPicker(tracked)
      }
      mountedColorPickers.clear()
    }
  }, [fontFaces, fontLibraryReady, language, sheets, t])
}
