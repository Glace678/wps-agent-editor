import { useCallback, useEffect, useRef, useState } from 'react'
import { safeStorage } from '@/lib/safe-storage'
import { getThemePreference, setThemePreference, type ThemePreference } from '@/lib/theme'
import { readBooleanSetting } from './text-editor/settings'
import { spellCheckFormatForName, type SpellCheckFormat } from './text-editor/format'

function useTogglePreference(key: string) {
  const [value, setValue] = useState(() => readBooleanSetting(key, true))
  const toggle = useCallback(() => {
    setValue((current) => {
      const next = !current
      safeStorage.set(key, String(next))
      return next
    })
  }, [key])
  return [value, toggle] as const
}

type Startup = 'restore' | 'new'
type OpenFile = 'tab' | 'window'

export function useNotepadPreferences() {
  const [wordWrap, onWordWrapChange] = useTogglePreference('notepad-word-wrap')
  const [statusBar, toggleStatusBar] = useTogglePreference('notepad-status-bar')
  const [formattingEnabled, onFormattingChange] = useTogglePreference('notepad-formatting-enabled')
  const [spellCheck, onSpellCheckChange] = useTogglePreference('notepad-spell-check')
  const [recentFilesEnabled, onRecentFilesChange] = useTogglePreference('notepad-recent-files')
  const [autoCorrect, onAutoCorrectChange] = useTogglePreference('notepad-auto-correct')
  const [themePreference, setTheme] = useState<ThemePreference>(getThemePreference)
  const [openFileBehavior, setOpen] = useState<OpenFile>(() =>
    safeStorage.get('notepad-open-files-in') === 'window' ? 'window' : 'tab')
  const [startupBehavior, setStartup] = useState<Startup>(() =>
    safeStorage.get('notepad-startup-behavior') === 'new' ? 'new' : 'restore')
  const [spellCheckFormats, setSpellCheckFormats] = useState<Record<SpellCheckFormat, boolean>>(() => ({
    txt: readBooleanSetting('notepad-spell-check-txt', true),
    markdown: readBooleanSetting('notepad-spell-check-markdown', true),
    subtitles: readBooleanSetting('notepad-spell-check-subtitles', true),
    lrc: readBooleanSetting('notepad-spell-check-lrc', true),
    lic: readBooleanSetting('notepad-spell-check-lic', true),
  }))
  const formatsInitializedRef = useRef(false)
  useEffect(() => {
    if (!formatsInitializedRef.current) {
      formatsInitializedRef.current = true
      return
    }
    for (const [format, enabled] of Object.entries(spellCheckFormats)) {
      safeStorage.set(`notepad-spell-check-${format}`, String(enabled))
    }
  }, [spellCheckFormats])

  const onSpellCheckFormatChange = useCallback((format: SpellCheckFormat) => {
    setSpellCheckFormats((current) => ({ ...current, [format]: !current[format] }))
  }, [])
  const onThemePreferenceChange = useCallback((value: ThemePreference) => {
    setTheme(value)
    setThemePreference(value)
  }, [])
  const onOpenFileBehaviorChange = useCallback((value: OpenFile) => {
    setOpen(value)
    safeStorage.set('notepad-open-files-in', value)
  }, [])
  const onStartupBehaviorChange = useCallback((value: Startup) => {
    setStartup(value)
    safeStorage.set('notepad-startup-behavior', value)
  }, [])
  function allowsSpellCheck(filename: string) {
    const format = spellCheckFormatForName(filename)
    return spellCheck && format !== null && spellCheckFormats[format]
  }
  return {
    statusBar, toggleStatusBar, allowsSpellCheck,
    settings: {
      wordWrap, onWordWrapChange, formattingEnabled, onFormattingChange,
      spellCheck, onSpellCheckChange, spellCheckFormats, onSpellCheckFormatChange,
      recentFilesEnabled, onRecentFilesChange, autoCorrect, onAutoCorrectChange, themePreference,
      onThemePreferenceChange,
      openFileBehavior, onOpenFileBehaviorChange,
      startupBehavior, onStartupBehaviorChange,
    },
  }
}
