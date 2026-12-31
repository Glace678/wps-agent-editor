import type { TranslationKey } from '../i18n'
import type { ShortcutBinding } from './types'

type Translate = (key: TranslationKey) => string

const STATIC_NATIVE_MENU_TRANSLATION_KEYS: Readonly<Record<string, TranslationKey>> = {
  'nativeMenu.openFolder': 'menu.openFolder',
  'nativeMenu.reload': 'menu.reload',
  'nativeMenu.toggleFullscreen': 'menu.toggleFullscreen',
  'nativeMenu.runMultiAgent': 'menu.runMultiAgent',
}

export function getShortcutCommandTranslationKey(bindingId: string): TranslationKey {
  const nativeMenuKey = STATIC_NATIVE_MENU_TRANSLATION_KEYS[bindingId]
  if (nativeMenuKey) return nativeMenuKey
  const [head = '', ...tail] = bindingId.split('.')
  const key = head + tail
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join('')
  return `shortcutCommands.${key}` as TranslationKey
}

export function getLocalizedShortcutCommandLabel(
  binding: ShortcutBinding,
  translate: Translate,
): string {
  return translate(getShortcutCommandTranslationKey(binding.id))
}
