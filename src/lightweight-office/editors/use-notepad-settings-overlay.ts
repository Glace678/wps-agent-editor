import { useCallback, useEffect, useRef, useState } from 'react'

export function useNotepadSettingsOverlay() {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsPageRef = useRef<HTMLElement>(null)
  const settingsExitAnimationRef = useRef<Animation | null>(null)
  // Windows Notepad: document zoom (wheel AND keyboard) is inert while the
  // settings surface is shown — zoom only ever scales the document text.
  const settingsOpenRef = useRef(false)
  settingsOpenRef.current = settingsOpen
  const closeSettings = useCallback(() => {
    if (!settingsOpenRef.current) return
    const page = settingsPageRef.current
    settingsOpenRef.current = false
    settingsExitAnimationRef.current?.cancel()

    if (
      !page
      || typeof page.animate !== 'function'
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      setSettingsOpen(false)
      return
    }

    const animation = page.animate(
      [
        { opacity: 1, transform: 'translateX(0)' },
        { opacity: 0, transform: 'translateX(18px)' },
      ],
      { duration: 167, easing: 'cubic-bezier(1, 0, 1, 1)', fill: 'forwards' },
    )
    settingsExitAnimationRef.current = animation
    animation.finished.then(() => {
      if (settingsExitAnimationRef.current !== animation) return
      settingsExitAnimationRef.current = null
      setSettingsOpen(false)
    }).catch(() => {
      if (settingsExitAnimationRef.current !== animation) return
      settingsExitAnimationRef.current = null
      setSettingsOpen(false)
    })
  }, [])

  useEffect(() => {
    if (!settingsOpen) return
    settingsExitAnimationRef.current?.cancel()
    settingsExitAnimationRef.current = null
    settingsOpenRef.current = true
  }, [settingsOpen])

  return { settingsOpen, setSettingsOpen, settingsOpenRef, settingsPageRef, closeSettings }
}
