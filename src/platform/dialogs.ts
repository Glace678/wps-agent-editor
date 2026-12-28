import { desktopApi } from './desktop-api'
import { isTauriAvailable } from './transport'

export interface DialogHandlers {
  confirm: (message: string, title?: string) => boolean | Promise<boolean>
  alert: (message: string, title?: string) => void | Promise<void>
}

let configuredHandlers: Partial<DialogHandlers> | undefined

/**
 * Configure dialog test doubles for unit/structural tests.
 * Pass `undefined` to restore default Tauri/browser dispatch.
 */
export function configureDialogHandlers(handlers: Partial<DialogHandlers> | undefined): void {
  configuredHandlers = handlers
}

export async function confirmDialog(message: string, title?: string): Promise<boolean> {
  if (configuredHandlers?.confirm) {
    return Boolean(await configuredHandlers.confirm(message, title))
  }
  if (isTauriAvailable()) {
    return desktopApi.app.confirm(message, title)
  }
  if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
    return Boolean(window.confirm(message))
  }
  return false
}

export async function alertDialog(message: string, title?: string): Promise<void> {
  if (configuredHandlers?.alert) {
    await configuredHandlers.alert(message, title)
    return
  }
  if (isTauriAvailable()) {
    await desktopApi.app.alert(message, title)
    return
  }
  if (typeof window !== 'undefined' && typeof window.alert === 'function') {
    window.alert(message)
  }
}
