export type {
  CapturedShortcutChord,
  DispatchResult,
  KeyEventLike,
  OfficeActionId,
  OfficeActionInvocation,
  OfficeActionSource,
  ParsedChord,
  ShortcutBinding,
  ShortcutCategory,
  ShortcutContext,
  ShortcutHandler,
  ShortcutHandlerMap,
  ShortcutModifier,
} from './types'

export {
  OFFICE_SHORTCUT_CATALOG,
  OFFICE_SHORTCUT_CATALOG_COUNT,
  getBindingById,
  getCatalogBindingsForContext,
  getDefaultChordForAction,
  getOfficeShortcutCatalog,
  getShortcutSettingsRows,
} from './catalog'

export {
  areShortcutChordsEquivalent,
  captureShortcutChord,
  findShortcutConflicts,
  formatChordDisplay,
  getDefaultActionChordMap,
  isMacPlatform,
  isReservedImeToggleShortcut,
  matchKeyEvent,
  normalizeEventKey,
  parseChord,
  resolveActionFromEvent,
  shortcutChordsConflict,
  shortcutContextsOverlap,
  type CaptureShortcutChordOptions,
  type MatchKeyEventOptions,
  type ResolveOptions,
} from './match'

export {
  CHORD_OVERRIDES_EVENT,
  __setActiveForTests,
  dispatchOfficeShortcut,
  getActiveShortcutContext,
  getChordOverrides,
  initChordOverridesFromStorage,
  invokeOfficeAction,
  loadChordOverrides,
  registerOfficeShortcutHandlers,
  resolveOfficeShortcut,
  saveChordOverrides,
} from './registry'

export {
  NATIVE_MENU_SHORTCUT_BINDINGS,
  buildNativeMenuAccelerators,
  chordToNativeAccelerator,
} from './native-menu-sync'

export { useOfficeShortcuts } from './useOfficeShortcuts'
export {
  runWithoutGlobalOfficeShortcuts,
  useGlobalOfficeShortcutListener,
} from './useGlobalOfficeShortcutListener'

export {
  getLocalizedShortcutCommandLabel,
  getShortcutCommandTranslationKey,
} from './i18n'
