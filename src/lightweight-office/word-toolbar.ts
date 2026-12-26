import type { SystemFontFace } from './utils/system-fonts'
import { getOrderedFontFamilyEntries } from './utils/system-fonts'
import type { LanguageCode } from '../lib/i18n'
import { getWordToolbarTexts, resolveWordDocumentModeFromLabel } from './word-toolbar-i18n'

/**
 * SuperDoc 完整工具栏配置。
 *
 * hideButtons + responsiveToContainer：容器变窄时把装不下的按钮收进「⋯」溢出菜单
 *（与 Excel 的 fortune-toolbar-more 类似）。
 *
 * IMPORTANT: SuperDoc 在传入自定义 `groups` 时，会用各组 name 的并集过滤
 * `toolbarItems` / `overflowItems`。内置的 `overflow`（三点按钮）必须显式列入
 * 某一组，否则溢出项会被计算出来却没有入口，表现为按钮直接消失。
 */
export const FULL_WORD_TOOLBAR_GROUPS = {
  left: [
    'undo',
    'redo',
    'search',
  ],
  center: [
    // 文本格式
    'bold',
    'italic',
    'underline',
    'strike',
    'clearFormatting',
    'copyFormat',
    // 字体
    'fontFamily',
    'fontSize',
    'color',
    'highlight',
    // 段落
    'linkedStyles',
    'textAlign',
    'list',
    'numberedlist',
    'indentleft',
    'indentright',
    'lineHeight',
    // 插入
    'link',
    'image',
    'table',
    'tableActions',
    // SuperDoc overflow (⋯) control — required when using custom groups
    'overflow',
  ],
  right: [
    'formattingMarks',
    'zoom',
    'documentMode',
    'addComment',
    'acceptTrackedChangeBySelection',
    'rejectTrackedChangeOnSelection',
  ],
} as const

/**
 * Excel 工具栏「更多」同款横向三点（SuperDoc 内置 overflow 图标是竖向 ⋮）。
 * 与 SuperDoc 内置图标一致：不带 fill，由工具栏文字颜色着色。
 */
const HORIZONTAL_OVERFLOW_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 448 512"><path d="M8 256a56 56 0 1 1 112 0A56 56 0 1 1 8 256zm160 0a56 56 0 1 1 112 0 56 56 0 1 1-112 0zm160 0a56 56 0 1 1 112 0 56 56 0 1 1-112 0z"/></svg>'

/**
 * 新建批注工具栏图标（与 SuperDoc 内置图标一致：不带 fill，由工具栏文字颜色着色）。
 */
const ADD_COMMENT_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><path d="M160 368c26.5 0 48 21.5 48 48l0 16 72.5-54.4c8.3-6.2 18.4-9.6 28.8-9.6L448 368c8.8 0 16-7.2 16-16l0-288c0-8.8-7.2-16-16-16L64 48c-8.8 0-16 7.2-16 16l0 288c0 8.8 7.2 16 16 16l96 0zm48 124l-.2 .2-5.1 3.8-17.1 12.8c-4.8 3.6-11.3 4.2-16.8 1.5s-8.8-8.2-8.8-14.3l0-21.3 0-6.4 0-.3 0-4 0-48-48 0-48 0c-35.3 0-64-28.7-64-64L0 64C0 28.7 28.7 0 64 0L448 0c35.3 0 64 28.7 64 64l0 288c0 35.3-28.7 64-64 64l-138.7 0L208 492zM232 120c0-13.3 10.7-24 24-24s24 10.7 24 24l0 64 64 0c13.3 0 24 10.7 24 24s-10.7 24-24 24l-64 0 0 64c0 13.3-10.7 24-24 24s-24-10.7-24-24l0-64-64 0c-13.3 0-24-10.7-24-24s10.7-24 24-24l64 0 0-64z"/></svg>'

export interface WordToolbarFontOption {
  label: string
  key: string
  props: {
    style: { fontFamily: string }
    'data-item'?: string
  }
}

export function buildWordToolbarFonts(fontFaces: readonly SystemFontFace[]): WordToolbarFontOption[] {
  // Shared menu order: Chinese families first (pinyin), then Western A→Z.
  return getOrderedFontFamilyEntries(fontFaces).map(({ familyName, displayName }) => ({
    // SuperDoc applies `label` to the document. Localized display names (宋体 /
    // 黑体…) are valid CSS font-family names on Windows and standard in DOCX,
    // so the menu shows what Excel shows while `key`/preview stay canonical.
    label: displayName || familyName,
    key: familyName,
    props: {
      style: { fontFamily: familyName },
      'data-item': 'btn-fontFamily-option',
    },
  }))
}

interface SuperdocFontToolbarLike {
  config?: { fonts?: unknown }
  toolbarItems?: unknown[]
  overflowItems?: unknown[]
  allItems?: unknown[]
  emit?: (event: string, ...args: unknown[]) => void
}

function readItemName(item: unknown): string {
  if (!item || typeof item !== 'object') return ''
  const raw = (item as { name?: unknown }).name
  if (typeof raw === 'string') return raw
  if (raw && typeof raw === 'object' && 'value' in raw && typeof (raw as { value?: unknown }).value === 'string') {
    return (raw as { value: string }).value
  }
  return ''
}

/**
 * Hot-patch SuperDoc's reactive `fontFamily` dropdown options in-place when
 * async system font enumeration resolves, avoiding any `<SuperDocEditor>`
 * remount or blocking initial document render behind the font IPC.
 */
export function syncWordToolbarFonts(
  toolbar: SuperdocFontToolbarLike | null | undefined,
  fontFaces: readonly SystemFontFace[],
): boolean {
  if (!toolbar) return false
  const nextFonts = buildWordToolbarFonts(fontFaces)
  if (toolbar.config) {
    toolbar.config.fonts = nextFonts
  }
  const collections = [toolbar.toolbarItems, toolbar.overflowItems, toolbar.allItems]
  const seen = new Set<object>()
  let updated = false
  for (const list of collections) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!item || typeof item !== 'object' || seen.has(item)) continue
      seen.add(item)
      if (readItemName(item) !== 'fontFamily') continue
      const nested = (item as { nestedOptions?: { value?: unknown } | unknown[] }).nestedOptions
      if (nested && typeof nested === 'object' && 'value' in nested) {
        nested.value = nextFonts
        updated = true
      } else if (Array.isArray(nested)) {
        nested.splice(0, nested.length, ...nextFonts)
        updated = true
      }
    }
  }
  if (updated) {
    toolbar.emit?.('toolbar-items-changed')
  }
  return updated
}

export interface WordEditorModuleOptions {
  onAddComment?: () => void
}

interface SuperdocCommandToolbarLike {
  emitCommand?: (payload: {
    item?: { name?: { value?: string } | string }
    argument?: unknown
    option?: unknown
  }) => unknown
}

/**
 * SuperDoc 1.44's built-in `documentMode` dropdown emits the localized option
 * `label` (e.g. "修订") to `emitCommand`, whereas its headless `document-mode`
 * executor only accepts canonical `'editing' | 'suggesting' | 'viewing'`.
 * Normalize localized labels before delegating to the original `emitCommand`.
 */
export function installWordDocumentModeCommandPolicy(
  toolbar: SuperdocCommandToolbarLike | null | undefined,
): () => void {
  if (!toolbar || typeof toolbar.emitCommand !== 'function') return () => {}
  const original = toolbar.emitCommand
  const wrapped: NonNullable<SuperdocCommandToolbarLike['emitCommand']> = function (
    this: unknown,
    payload,
  ) {
    const name = readItemName(payload?.item)
    if (name === 'documentMode') {
      const normalized = resolveWordDocumentModeFromLabel(payload?.argument)
      if (normalized) {
        return original.call(this, { ...payload, argument: normalized })
      }
    }
    return original.call(this, payload)
  }
  toolbar.emitCommand = wrapped
  return () => {
    if (toolbar.emitCommand === wrapped) {
      toolbar.emitCommand = original
    }
  }
}

export function createFullWordEditorModules(
  fontFaces: readonly SystemFontFace[],
  language: LanguageCode,
  options?: WordEditorModuleOptions,
) {
  const fonts = buildWordToolbarFonts(fontFaces)
  const texts = getWordToolbarTexts(language)

  return {
    toolbar: {
      // 装不下的按钮进入 overflowItems，由「⋯」菜单展示（非永久丢弃）
      hideButtons: true,
      // 按工具栏容器宽度重算可见/溢出项（侧栏收起/窗口缩放时更新三点菜单）
      responsiveToContainer: true,
      // 溢出按钮换成 Excel「更多」同款横向 ⋯
      icons: { overflow: HORIZONTAL_OVERFLOW_ICON_SVG },
      showFormattingMarksButton: true,
      toolbarGroups: ['left', 'center', 'right'],
      groups: {
        left: [...FULL_WORD_TOOLBAR_GROUPS.left],
        center: [...FULL_WORD_TOOLBAR_GROUPS.center],
        right: [...FULL_WORD_TOOLBAR_GROUPS.right],
      },
      customButtons: [
        {
          type: 'button' as const,
          name: 'addComment',
          command: () => {
            options?.onAddComment?.()
          },
          icon: ADD_COMMENT_ICON_SVG,
          tooltip: texts.addComment,
          attributes: {
            ariaLabel: texts.addComment,
            'data-item': 'btn-addComment',
          },
        },
      ],
      texts,
      fonts,
    },
    // 启用内置查找/替换浮层（工具栏 search 会用到）
    surfaces: {
      findReplace: true,
    },
    comments: {
      readOnly: false,
      allowResolve: true,
      displayMode: 'auto' as const,
    },
    trackChanges: {
      enabled: true,
      visible: true,
      mode: 'review' as const,
    },
  }
}
