import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'
import { findTextMatches, replaceTextMatches, type FindOptions, type TextMatch } from './text-editor-utils'

interface FindDocument {
  text: string
  selection: TextMatch
  textRef: { readonly current: string }
  textareaRef: RefObject<HTMLTextAreaElement>
  previewRef?: RefObject<HTMLElement>
  currentSelection: () => TextMatch
  focusSelection: (start: number, end?: number) => void
  replaceSelection: (replacement: string) => void
  applyText: (text: string, start: number, end: number, recordHistory: boolean) => void
}

export function useNotepadFind({
  text, selection, textRef, textareaRef, previewRef, currentSelection, focusSelection, replaceSelection, applyText,
}: FindDocument) {
  const findInputRef = useRef<HTMLInputElement>(null)
  const replaceInputRef = useRef<HTMLInputElement>(null)
  const wasFindOpenRef = useRef(false)
  const wasReplaceModeRef = useRef(false)
  const [findOpen, setFindOpen] = useState(false)
  const [replaceMode, setReplaceMode] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [replaceText, setReplaceText] = useState('')
  const [findOptions, setFindOptions] = useState<FindOptions>({
    matchCase: false,
    wrapAround: true,
  })

  useEffect(() => {
    if (!findOpen) {
      wasFindOpenRef.current = false
      wasReplaceModeRef.current = false
      return
    }
    const justOpened = !wasFindOpenRef.current
    const justExpandedReplace = wasFindOpenRef.current && !wasReplaceModeRef.current && replaceMode
    wasFindOpenRef.current = true
    wasReplaceModeRef.current = replaceMode

    if (justOpened) {
      const frame = requestAnimationFrame(() => {
        findInputRef.current?.focus({ preventScroll: true })
        findInputRef.current?.select()
      })
      return () => cancelAnimationFrame(frame)
    }
    if (justExpandedReplace) {
      const frame = requestAnimationFrame(() => {
        replaceInputRef.current?.focus({ preventScroll: true })
      })
      return () => cancelAnimationFrame(frame)
    }
  }, [findOpen, replaceMode])

  const openFind = useCallback((replace: boolean) => {
    const range = currentSelection()
    const selected = textRef.current.slice(range.start, range.end)
    if (selected && !selected.includes('\n')) setFindQuery(selected)
    setReplaceMode(replace)
    setFindOpen(true)
  }, [currentSelection, textRef])

  const closeFind = useCallback(() => {
    setFindOpen(false)
    requestAnimationFrame(() => {
      if (hasOpenModalDialog()) return
      const target = textareaRef.current?.isConnected
        ? textareaRef.current
        : previewRef?.current?.isConnected
          ? previewRef.current
          : null
      target?.focus({ preventScroll: true })
    })
  }, [previewRef, textareaRef])

  const navigateFind = useCallback(
    (direction: 1 | -1) => {
      const matches = findTextMatches(textRef.current, findQuery, findOptions)
      if (!matches.length) {
        findInputRef.current?.focus()
        return
      }

      const range = currentSelection()
      let match
      if (direction === 1) {
        const from = range.end > range.start ? range.end : range.start
        match = matches.find((candidate) => candidate.start >= from)
          || (findOptions.wrapAround ? matches[0] : undefined)
      } else {
        match = [...matches].reverse().find((candidate) => candidate.end <= range.start)
          || (findOptions.wrapAround ? matches[matches.length - 1] : undefined)
      }
      if (!match) return
      focusSelection(match.start, match.end)
    },
    [currentSelection, findOptions, findQuery, focusSelection, textRef],
  )

  const replaceCurrentMatch = useCallback(() => {
    if (!findQuery) return
    const range = currentSelection()
    const selected = textRef.current.slice(range.start, range.end)
    const selectedMatches = findTextMatches(selected, findQuery, findOptions)
    if (selectedMatches.length === 1 && selectedMatches[0].start === 0 && selectedMatches[0].end === selected.length) {
      replaceSelection(replaceText)
      navigateFind(1)
      return
    }
    navigateFind(1)
  }, [currentSelection, findOptions, findQuery, navigateFind, replaceSelection, replaceText, textRef])

  const replaceAllMatches = useCallback(() => {
    const matches = findTextMatches(textRef.current, findQuery, findOptions)
    if (!matches.length) return
    const next = replaceTextMatches(textRef.current, matches, replaceText)
    const caret = matches[0].start + replaceText.length
    applyText(next, caret, caret, true)
    focusSelection(caret)
  }, [applyText, findOptions, findQuery, focusSelection, replaceText, textRef])

  const matches = useMemo(
    () => findOpen ? findTextMatches(text, findQuery, findOptions) : [],
    [findOpen, findOptions, findQuery, text],
  )
  const activeMatch = useMemo(
    () => matches.findIndex(
      (match) => match.start === selection.start && match.end === selection.end,
    ),
    [matches, selection.end, selection.start],
  )
  return {
    findOpen, replaceMode, openFind, closeFind, navigateFind, replaceCurrentMatch, setFindOpen,
    findBarProps: {
      inputRef: findInputRef, replaceInputRef, query: findQuery, replaceMode, replaceText, options: findOptions,
      matchCount: matches.length, activeMatch, onQueryChange: setFindQuery,
      onReplaceTextChange: setReplaceText, onToggleReplaceMode: () => setReplaceMode(value => !value),
      onOptionsChange: setFindOptions, onNavigate: navigateFind, onReplace: replaceCurrentMatch,
      onReplaceAll: replaceAllMatches, onClose: closeFind,
    },
  }
}
