import { useEffect, useRef } from 'react'
import {
  initChordOverridesFromStorage,
  registerOfficeShortcutHandlers,
} from './registry'
import type { ShortcutContext, ShortcutHandlerMap } from './types'

let storageInitialized = false

/**
 * Register Office-style shortcut handlers for the active editor surface.
 * Parent shell (or this hook) dispatches via the shared catalog — editors
 * only implement action handlers, never redefine default chords.
 */
export function useOfficeShortcuts(
  context: ShortcutContext,
  handlers: ShortcutHandlerMap,
  enabled = true,
): void {
  const handlersRef = useRef<ShortcutHandlerMap>(handlers)
  handlersRef.current = handlers

  useEffect(() => {
    if (!storageInitialized) {
      initChordOverridesFromStorage()
      storageInitialized = true
    }
  }, [])

  useEffect(() => {
    if (!enabled) return
    const delegatingHandlers = new Proxy<ShortcutHandlerMap>({} as ShortcutHandlerMap, {
      get(_target, prop) {
        return Reflect.get(handlersRef.current, prop, handlersRef.current)
      },
      has(_target, prop) {
        return Reflect.has(handlersRef.current, prop)
      },
      ownKeys() {
        return Reflect.ownKeys(handlersRef.current)
      },
      getOwnPropertyDescriptor(_target, prop) {
        const descriptor = Reflect.getOwnPropertyDescriptor(handlersRef.current, prop)
        if (!descriptor) return undefined
        return { ...descriptor, configurable: true }
      },
    })
    return registerOfficeShortcutHandlers(context, delegatingHandlers)
  }, [context, enabled])
}
