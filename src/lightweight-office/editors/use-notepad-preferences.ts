import { useEffect, useState } from 'react'
import { getThemePreference, setThemePreference, type ThemePreference } from '@/lib/theme'
import { readBooleanSetting } from './text-editor/settings'
import { spellCheckFormatForName, type SpellCheckFormat } from './text-editor/format'

function useTogglePreference(key: string, writeInitial = false) {
  const [value, setValue] = useState(() => readBooleanSetting(key, true))
  useEffect(() => { if (writeInitial) localStorage.setItem(key, String(value)) }, [key, value, writeInitial])
  function toggle() {
    setValue(current => {
      if (!writeInitial) localStorage.setItem(key, String(!current))
      return !current
    })
  }
  return [value, toggle] as const
}

type Startup = 'restore' | 'new'
type OpenFile = 'tab' | 'window'

export function useNotepadPreferences() {
  const [wordWrap, onWordWrapChange] = useTogglePreference('notepad-word-wrap', true)
  const [statusBar, toggleStatusBar] = useTogglePreference('notepad-status-bar', true)
  const [formattingEnabled, onFormattingChange] = useTogglePreference('notepad-formatting-enabled')
  const [spellCheck, onSpellCheckChange] = useTogglePreference('notepad-spell-check')
  const [recentFilesEnabled, onRecentFilesChange] = useTogglePreference('notepad-recent-files')
  const [autoCorrect, onAutoCorrectChange] = useTogglePreference('notepad-auto-correct')
  const [themePreference, setTheme] = useState<ThemePreference>(getThemePreference)
  const [openFileBehavior, setOpen] = useState<OpenFile>(() =>
    localStorage.getItem('notepad-open-files-in') === 'window' ? 'window' : 'tab')
  const [startupBehavior, setStartup] = useState<Startup>(() =>
    localStorage.getItem('notepad-startup-behavior') === 'new' ? 'new' : 'restore')
  const [spellCheckFormats, setSpellCheckFormats] = useState<Record<SpellCheckFormat, boolean>>(() => ({
    txt: readBooleanSetting('notepad-spell-check-txt', true),
    markdown: readBooleanSetting('notepad-spell-check-markdown', true),
    subtitles: readBooleanSetting('notepad-spell-check-subtitles', true),
    lrc: readBooleanSetting('notepad-spell-check-lrc', true),
    lic: readBooleanSetting('notepad-spell-check-lic', true),
  }))
  function onSpellCheckFormatChange(format: SpellCheckFormat) {
    setSpellCheckFormats(current => {
      const next = !current[format]
      localStorage.setItem(`notepad-spell-check-${format}`, String(next))
      return { ...current, [format]: next }
    })
  }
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
      onThemePreferenceChange: (value: ThemePreference) => { setTheme(value); setThemePreference(value) },
      openFileBehavior, onOpenFileBehaviorChange: (value: OpenFile) => {
        setOpen(value)
        localStorage.setItem('notepad-open-files-in', value)
      },
      startupBehavior, onStartupBehaviorChange: (value: Startup) => {
        setStartup(value)
        localStorage.setItem('notepad-startup-behavior', value)
      },
    },
  }
}
