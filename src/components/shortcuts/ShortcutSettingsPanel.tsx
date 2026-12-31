import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  areShortcutChordsEquivalent,
  captureShortcutChord,
  findShortcutConflicts,
  formatChordDisplay,
  getChordOverrides,
  getLocalizedShortcutCommandLabel,
  getOfficeShortcutCatalog,
  getShortcutSettingsRows,
  isMacPlatform,
  isReservedImeToggleShortcut,
  parseChord,
  saveChordOverrides,
  type ShortcutBinding,
  type ShortcutCategory,
  type ShortcutContext,
  type ShortcutModifier,
} from '@/lib/office-shortcuts'
import { isImeComposing } from '@/lib/ime'
import { useTranslation, type TranslationApi } from '@/lib/i18n/runtime'

export { getShortcutSettingsRows }

/**
 * 边界校验：持久化的覆盖值必须是已知 binding 对应的非空、可解析 chord 字符串。
 * 畸形 localStorage（如 `{"file.save":123}`）在进入面板/渲染前即被丢弃，
 * 避免对非字符串调用 toLowerCase/trim 抛 TypeError。
 */
function sanitizeOverrides(raw: Record<string, unknown>): Record<string, string> {
  const knownIds = new Set(getOfficeShortcutCatalog().map((binding) => binding.id))
  const clean: Record<string, string> = {}
  for (const [id, value] of Object.entries(raw)) {
    if (!knownIds.has(id)) continue
    if (typeof value !== 'string') continue
    if (!value.trim()) continue
    try {
      if (!parseChord(value).key) continue
    } catch {
      continue
    }
    clean[id] = value
  }
  return clean
}

/** 读取某个 binding 的有效覆盖值，非法/缺失时回退默认 chord。 */
function resolveChord(overrides: Record<string, string>, binding: ShortcutBinding): string {
  const value = overrides[binding.id]
  return typeof value === 'string' && value.trim() ? value : binding.defaultChord
}

const CATEGORY_KEY = {
  file: 'shortcutSettings.categoryFile',
  edit: 'shortcutSettings.categoryEdit',
  format: 'shortcutSettings.categoryFormat',
  view: 'shortcutSettings.categoryView',
  navigate: 'shortcutSettings.categoryNavigate',
  insert: 'shortcutSettings.categoryInsert',
  help: 'shortcutSettings.categoryHelp',
} as const

function formatShortcutContext(
  context: ShortcutContext | 'all',
  t: TranslationApi['t'],
): string {
  switch (context) {
    case 'word':
      return 'Word'
    case 'excel':
      return 'Excel'
    case 'all':
      return t('shortcutSettings.allContexts')
    case 'text':
      return t('shortcutSettings.textContext')
  }
}

function contextLabel(binding: ShortcutBinding, t: TranslationApi['t']): string {
  if (binding.contexts.includes('all')) return t('shortcutSettings.allContexts')
  return binding.contexts
    .map((context) => formatShortcutContext(context, t))
    .join(' / ')
}

function getRecorderBorderClass(hasConflict: boolean, isRecording: boolean): string {
  if (hasConflict) {
    return 'border-[#c42b1c] text-[#c42b1c] focus:border-[#c42b1c] focus:ring-1 focus:ring-[#c42b1c]/30 dark:border-[#ff7b72] dark:text-[#ff7b72] dark:focus:border-[#ff7b72] dark:focus:ring-[#ff7b72]/35'
  }
  if (isRecording) {
    return 'border-[#0067c0] ring-1 ring-[#0067c0]/30 dark:border-[#6cb6ff] dark:ring-[#6cb6ff]/35'
  }
  return 'border-black/15 hover:border-black/30 focus:border-[#0067c0] focus:ring-1 focus:ring-[#0067c0]/25 dark:border-white/15 dark:hover:border-white/30 dark:focus:border-[#6cb6ff] dark:focus:ring-[#6cb6ff]/30'
}

/**
 * 快捷键设置 — driven by the same OFFICE_SHORTCUT_CATALOG used at runtime.
 */
export function ShortcutSettingsPanel({ onClose }: { onClose?: () => void }) {
  const { language, t } = useTranslation()
  const catalog = useMemo(() => getOfficeShortcutCatalog(), [])
  const [overrides, setOverrides] = useState<Record<string, string>>(() =>
    sanitizeOverrides(getChordOverrides() as Record<string, unknown>),
  )
  const [filter, setFilter] = useState('')
  const [savedFlash, setSavedFlash] = useState(false)
  const [recordingId, setRecordingId] = useState<string | null>(null)
  const [draftChord, setDraftChord] = useState('')
  const [conflicts, setConflicts] = useState<{
    bindingId: string
    bindings: ShortcutBinding[]
  } | null>(null)
  const [reservedErrorId, setReservedErrorId] = useState<string | null>(null)
  const latchedModifiers = useRef<ShortcutModifier[]>([])
  // #7: one-shot "saved" flash timer must be tracked and cleaned on unmount.
  const savedFlashTimerRef = useRef<number | null>(null)

  const flashSaved = () => {
    setSavedFlash(true)
    if (savedFlashTimerRef.current !== null) window.clearTimeout(savedFlashTimerRef.current)
    savedFlashTimerRef.current = window.setTimeout(() => {
      savedFlashTimerRef.current = null
      setSavedFlash(false)
    }, 1200)
  }

  useEffect(() => () => {
    if (savedFlashTimerRef.current !== null) window.clearTimeout(savedFlashTimerRef.current)
  }, [])

  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return catalog.filter((b) => {
      if (!q) return true
      const resolvedChord = resolveChord(overrides, b)
      const chord = resolvedChord.toLowerCase()
      const displayChord = formatChordDisplay(resolvedChord).toLowerCase()
      const defaultDisplayChord = formatChordDisplay(b.defaultChord).toLowerCase()
      const localizedLabel = getLocalizedShortcutCommandLabel(b, t).toLowerCase()
      return (
        localizedLabel.includes(q)
        || b.label.toLowerCase().includes(q)
        || b.labelEn.toLowerCase().includes(q)
        || b.actionId.toLowerCase().includes(q)
        || chord.includes(q)
        || displayChord.includes(q)
        || b.defaultChord.toLowerCase().includes(q)
        || defaultDisplayChord.includes(q)
      )
    })
  }, [catalog, filter, overrides, t])

  const grouped = useMemo(() => {
    const map = new Map<ShortcutCategory, ShortcutBinding[]>()
    for (const b of rows) {
      const list = map.get(b.category) ?? []
      list.push(b)
      map.set(b.category, list)
    }
    return map
  }, [rows])

  const clearRecordingState = () => {
    setRecordingId(null)
    setDraftChord('')
    setConflicts(null)
    setReservedErrorId(null)
    latchedModifiers.current = []
  }

  const resetAll = () => {
    clearRecordingState()
    setOverrides({})
    saveChordOverrides({})
    flashSaved()
  }

  const resetOne = (id: string) => {
    const next = { ...overrides }
    delete next[id]
    if (recordingId === id) {
      clearRecordingState()
    }
    setOverrides(next)
    saveChordOverrides(next)
  }

  const beginRecording = (id: string) => {
    setRecordingId(id)
    setDraftChord('')
    setConflicts(null)
    setReservedErrorId(null)
    setSavedFlash(false)
    latchedModifiers.current = []
  }

  const stopRecording = (id: string) => {
    if (recordingId !== id) return
    clearRecordingState()
  }

  const handleRecorderBlur = (id: string) => {
    latchedModifiers.current = []
    stopRecording(id)
  }

  const recordKeyUp = (
    event: ReactKeyboardEvent<HTMLInputElement>,
    binding: ShortcutBinding,
  ) => {
    if (latchedModifiers.current.length === 0) return

    const isMac = isMacPlatform()
    let releasedModifier: ShortcutModifier | null = null
    if (isMac ? event.key === 'Meta' : event.key === 'Control') {
      releasedModifier = 'Ctrl'
    } else if (event.key === 'Alt' || event.key === 'AltGraph') {
      releasedModifier = 'Alt'
    } else if (event.key === 'Shift') {
      releasedModifier = 'Shift'
    }
    if (!releasedModifier) return

    const nextModifiers = latchedModifiers.current.filter((modifier) => {
      if (modifier === releasedModifier) return false
      if (modifier === 'Ctrl') return isMac ? event.metaKey : event.ctrlKey
      if (modifier === 'Alt') return event.altKey
      if (modifier === 'Shift') return event.shiftKey
      return false
    })
    latchedModifiers.current = nextModifiers
    if (recordingId === binding.id) {
      setDraftChord(nextModifiers.join('+'))
    }
  }

  const recordKeyDown = (
    event: ReactKeyboardEvent<HTMLInputElement>,
    binding: ShortcutBinding,
  ) => {
    if (isImeComposing(event, { includeTab: true })) return

    const hasCommandModifier =
      (isMacPlatform() ? event.metaKey : event.ctrlKey)
      || event.altKey
      || latchedModifiers.current.includes('Ctrl')
      || latchedModifiers.current.includes('Alt')

    // Release Tab / Shift+Tab so keyboard focus moves normally and modal focus trap works.
    if (event.key === 'Tab' && !hasCommandModifier) {
      stopRecording(binding.id)
      return
    }

    // #9: Escape cancels recording instead of being captured as a binding.
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      stopRecording(binding.id)
      event.currentTarget.blur()
      return
    }

    event.preventDefault()
    event.stopPropagation()

    if (isReservedImeToggleShortcut(event.nativeEvent, latchedModifiers.current)) {
      latchedModifiers.current = []
      setDraftChord('')
      setConflicts(null)
      setReservedErrorId(binding.id)
      return
    }

    const captured = captureShortcutChord(event.nativeEvent, latchedModifiers.current)
    if (!captured) return

    setDraftChord(captured.chord)
    setConflicts(null)
    setReservedErrorId(null)
    if (!captured.complete) {
      latchedModifiers.current = captured.modifiers
      return
    }

    latchedModifiers.current = []
    const nextConflicts = findShortcutConflicts(binding.id, captured.chord, overrides)
    if (nextConflicts.length > 0) {
      setConflicts({ bindingId: binding.id, bindings: nextConflicts })
      return
    }

    const next = { ...overrides }
    if (areShortcutChordsEquivalent(captured.chord, binding.defaultChord)) {
      delete next[binding.id]
    } else {
      next[binding.id] = captured.chord
    }
    setOverrides(next)
    saveChordOverrides(next)
    setRecordingId(null)
    setDraftChord('')
    flashSaved()
    event.currentTarget.blur()
  }

  return (
    <div className="flex max-h-[min(70vh,560px)] flex-col text-[13px]" data-testid="shortcut-settings-panel">
      <p className="mb-3 text-[12px] opacity-70">
        {t('shortcutSettings.importedDescription', { count: catalog.length })}
        <strong className="sr-only" data-testid="shortcut-catalog-count">{catalog.length}</strong>
      </p>
      <input
        className="mb-3 h-8 w-full shrink-0 rounded-md border border-black/15 bg-white px-3 text-[13px] outline-none focus:border-[#0067c0] dark:border-white/15 dark:bg-[#202020]"
        placeholder={t('shortcutSettings.searchPlaceholder')}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        aria-label={t('shortcutSettings.searchPlaceholder')}
        data-testid="shortcut-settings-filter"
      />
      <div className="min-h-0 flex-1 overflow-y-auto rounded border border-black/10 dark:border-white/10">
        <table className="w-full border-collapse text-left">
          <thead className="sticky top-0 bg-[#f0f0f0] dark:bg-[#2a2a2a]">
            <tr className="text-[12px] opacity-80">
              <th className="px-2 py-1.5 font-medium">{t('shortcutSettings.command')}</th>
              <th className="px-2 py-1.5 font-medium">{t('shortcutSettings.shortcut')}</th>
              <th className="px-2 py-1.5 font-medium">{t('shortcutSettings.scope')}</th>
              <th className="px-2 py-1.5 font-medium w-16" />
            </tr>
          </thead>
          <tbody>
            {Array.from(grouped.entries()).map(([category, bindings]) => (
              <Fragment key={category}>
                <tr className="bg-black/[0.03] dark:bg-white/[0.04]">
                  <td colSpan={4} className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide opacity-60">
                    {t(CATEGORY_KEY[category])}
                  </td>
                </tr>
                {bindings.map((b) => {
                  const chord = resolveChord(overrides, b)
                  const customized = Boolean(overrides[b.id])
                  const localizedLabel = getLocalizedShortcutCommandLabel(b, t)
                  const isRecording = recordingId === b.id
                  const rowConflicts = conflicts?.bindingId === b.id ? conflicts.bindings : []
                  const hasReservedError = reservedErrorId === b.id
                  const hasError = rowConflicts.length > 0 || hasReservedError
                  const shownChord = isRecording && draftChord ? draftChord : chord
                  const conflictDescriptionId = `shortcut-conflict-${b.id}`
                  return (
                    <tr
                      key={b.id}
                      className="border-t border-black/5 dark:border-white/5"
                      data-shortcut-id={b.id}
                      data-action-id={b.actionId}
                      data-default-chord={b.defaultChord}
                    >
                      <td className="px-2 py-1.5">
                        <div>{localizedLabel}</div>
                        {language !== 'en' && (
                          <div className="text-[11px] opacity-50">{b.labelEn}</div>
                        )}
                      </td>
                      <td className="w-[200px] px-2 py-1.5 align-middle">
                        <input
                          readOnly
                          spellCheck={false}
                          value={formatChordDisplay(shownChord)}
                          className={`h-8 w-full max-w-[180px] cursor-text rounded-[4px] border bg-white px-2.5 text-center font-mono text-[12px] font-semibold outline-none transition-colors dark:bg-[#202020] ${getRecorderBorderClass(hasError, isRecording)}`}
                          aria-label={t('shortcutSettings.editShortcut', { command: localizedLabel })}
                          aria-invalid={hasError}
                          aria-describedby={hasError ? conflictDescriptionId : undefined}
                          data-shortcut-recorder
                          data-testid={`shortcut-recorder-${b.id}`}
                          data-recording={isRecording ? 'true' : 'false'}
                          onFocus={() => beginRecording(b.id)}
                          onClick={() => beginRecording(b.id)}
                          onKeyDown={(event) => recordKeyDown(event, b)}
                          onKeyUp={(event) => recordKeyUp(event, b)}
                          onBlur={() => handleRecorderBlur(b.id)}
                        />
                        {customized && !isRecording && (
                          <span className="mt-0.5 block text-[10px] text-[#0f6cbd] dark:text-[#6cb6ff]">{t('shortcutSettings.modified')}</span>
                        )}
                        {rowConflicts.length > 0 && (
                          <div
                            id={conflictDescriptionId}
                            className="mt-1 max-w-[180px] text-[11px] leading-4 text-[#c42b1c] dark:text-[#ff7b72]"
                            role="alert"
                          >
                            {t('shortcutSettings.conflict', {
                              commands: rowConflicts
                                .map((binding) => getLocalizedShortcutCommandLabel(binding, t))
                                .join(' / '),
                            })}
                          </div>
                        )}
                        {hasReservedError && (
                          <div
                            id={conflictDescriptionId}
                            className="mt-1 max-w-[180px] text-[11px] leading-4 text-[#c42b1c] dark:text-[#ff7b72]"
                            role="alert"
                          >
                            {t('shortcutSettings.reservedImeToggle')}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-1.5 text-[12px] opacity-70">{contextLabel(b, t)}</td>
                      <td className="px-2 py-1.5">
                        {customized && (
                          <button
                            type="button"
                            className="rounded-sm text-[11px] text-[#0f6cbd] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-[#6cb6ff]"
                            onClick={() => resetOne(b.id)}
                          >
                            {t('shortcutSettings.restore')}
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-3 flex items-center justify-between gap-2">
        <button
          type="button"
          className="h-8 rounded-[4px] border border-black/10 px-3 hover:bg-black/[0.04] dark:border-white/10 dark:hover:bg-white/[0.06]"
          onClick={resetAll}
        >
          {t('shortcutSettings.resetAll')}
        </button>
        <div className="flex items-center gap-2">
          {savedFlash && <span className="text-[12px] text-green-600 dark:text-emerald-400">{t('shortcutSettings.saved')}</span>}
          {onClose && (
            <button
              type="button"
              className="h-8 rounded-[4px] border border-[#0067c0] bg-[#0067c0] px-4 text-white hover:bg-[#005a9e]"
              onClick={onClose}
            >
              {t('shortcutSettings.done')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
