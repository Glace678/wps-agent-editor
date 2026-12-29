import { useState, useEffect, useRef } from 'react'
import { X, ChevronUp, ChevronDown } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import type { LanguageCode } from '@/lib/i18n'
import { useModalDialog } from '@/lib/use-modal-dialog'
import { isImeComposing } from '@/lib/ime'

export interface WordInsertTableDialogProps {
  open: boolean
  onClose: () => void
  onInsert: (rows: number, cols: number, fixedWidth?: number) => boolean | void
}

const STORAGE_KEY = 'word-table-insert-default-dims'

interface InsertTableTexts {
  title: string
  tableSize: string
  columns: string
  rows: string
  columnWidth: string
  fixedWidth: string
  cm: string
  autoWidth: string
  remember: string
  ok: string
  cancel: string
  increase: string
  decrease: string
}

const INSERT_TABLE_TEXTS: Record<LanguageCode, InsertTableTexts> = {
  'zh-CN': {
    title: '插入表格',
    tableSize: '表格尺寸',
    columns: '列数(C)',
    rows: '行数(R)',
    columnWidth: '列宽选择',
    fixedWidth: '固定列宽(W)',
    cm: '厘米',
    autoWidth: '自动列宽(F)',
    remember: '为新表格记忆此尺寸(S)',
    ok: '确定',
    cancel: '取消',
    increase: '增加',
    decrease: '减少',
  },
  en: {
    title: 'Insert Table',
    tableSize: 'Table Size',
    columns: 'Columns (C)',
    rows: 'Rows (R)',
    columnWidth: 'Column Width',
    fixedWidth: 'Fixed width (W)',
    cm: 'cm',
    autoWidth: 'Auto width (F)',
    remember: 'Remember dimensions for new tables (S)',
    ok: 'OK',
    cancel: 'Cancel',
    increase: 'Increase',
    decrease: 'Decrease',
  },
  ja: {
    title: '表の挿入',
    tableSize: '表のサイズ',
    columns: '列数(C)',
    rows: '行数(R)',
    columnWidth: '列幅の指定',
    fixedWidth: '固定列幅(W)',
    cm: 'cm',
    autoWidth: '自動調整(F)',
    remember: '新しい表の既定値として記憶(S)',
    ok: 'OK',
    cancel: 'キャンセル',
    increase: '増やす',
    decrease: '減らす',
  },
  es: {
    title: 'Insertar tabla',
    tableSize: 'Tamaño de tabla',
    columns: 'Columnas (C)',
    rows: 'Filas (R)',
    columnWidth: 'Ancho de columna',
    fixedWidth: 'Ancho fijo (W)',
    cm: 'cm',
    autoWidth: 'Ancho automático (F)',
    remember: 'Recordar dimensiones para tablas nuevas (S)',
    ok: 'Aceptar',
    cancel: 'Cancelar',
    increase: 'Aumentar',
    decrease: 'Disminuir',
  },
  pt: {
    title: 'Inserir Tabela',
    tableSize: 'Tamanho da tabela',
    columns: 'Colunas (C)',
    rows: 'Linhas (R)',
    columnWidth: 'Largura da coluna',
    fixedWidth: 'Largura fixa (W)',
    cm: 'cm',
    autoWidth: 'Largura automática (F)',
    remember: 'Lembrar dimensões para novas tabelas (S)',
    ok: 'OK',
    cancel: 'Cancelar',
    increase: 'Aumentar',
    decrease: 'Diminuir',
  },
  de: {
    title: 'Tabelle einfügen',
    tableSize: 'Tabellengröße',
    columns: 'Spalten (C)',
    rows: 'Zeilen (R)',
    columnWidth: 'Spaltenbreite',
    fixedWidth: 'Feste Spaltenbreite (W)',
    cm: 'cm',
    autoWidth: 'Automatische Spaltenbreite (F)',
    remember: 'Abmessungen für neue Tabellen speichern (S)',
    ok: 'OK',
    cancel: 'Abbrechen',
    increase: 'Erhöhen',
    decrease: 'Verringern',
  },
  fr: {
    title: 'Insérer un tableau',
    tableSize: 'Dimensions du tableau',
    columns: 'Colonnes (C)',
    rows: 'Lignes (R)',
    columnWidth: 'Largeur de colonne',
    fixedWidth: 'Largeur fixe (W)',
    cm: 'cm',
    autoWidth: 'Largeur automatique (F)',
    remember: 'Mémoriser les dimensions pour les nouveaux tableaux (S)',
    ok: 'OK',
    cancel: 'Annuler',
    increase: 'Augmenter',
    decrease: 'Diminuer',
  },
  ru: {
    title: 'Вставка таблицы',
    tableSize: 'Размер таблицы',
    columns: 'Число столбцов (C)',
    rows: 'Число строк (R)',
    columnWidth: 'Ширина столбца',
    fixedWidth: 'Постоянная ширина (W)',
    cm: 'см',
    autoWidth: 'Автоподбор (F)',
    remember: 'Сохранить размеры для новых таблиц (S)',
    ok: 'ОК',
    cancel: 'Отмена',
    increase: 'Увеличить',
    decrease: 'Уменьшить',
  },
  ar: {
    title: 'إدراج جدول',
    tableSize: 'حجم الجدول',
    columns: 'عدد الأعمدة (C)',
    rows: 'عدد الصفوف (R)',
    columnWidth: 'عرض الأعمدة',
    fixedWidth: 'عرض ثابت (W)',
    cm: 'سم',
    autoWidth: 'عرض تلقائي (F)',
    remember: 'تذكر الأبعاد للجداول الجديدة (S)',
    ok: 'موافق',
    cancel: 'إلغاء',
    increase: 'زيادة',
    decrease: 'تقليل',
  },
}

function clampDimension(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const rounded = Math.round(value)
  if (rounded < min || rounded > max) return null
  return rounded
}

/** Strictly parse the fixed column width: whole input must be a positive finite number. */
function parseFixedWidth(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value <= 0) return undefined
  return value
}

function getInitialDimensions(): { rows: number; cols: number; remember: boolean } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      // Reject negative / zero / decimal / out-of-range / NaN persisted values.
      const cols = clampDimension(parsed.cols, 1, 63)
      const rows = clampDimension(parsed.rows, 1, 1000)
      if (cols !== null && rows !== null) {
        return { rows, cols, remember: true }
      }
    }
  } catch {
    // ignore storage errors
  }
  return { rows: 2, cols: 5, remember: false }
}

export function WordInsertTableDialog({ open, onClose, onInsert }: WordInsertTableDialogProps) {
  const { language } = useTranslation()
  const texts = INSERT_TABLE_TEXTS[language as LanguageCode] ?? INSERT_TABLE_TEXTS.en
  const initial = getInitialDimensions()
  const [colsInput, setColsInput] = useState(String(initial.cols))
  const [rowsInput, setRowsInput] = useState(String(initial.rows))
  const [widthMode, setWidthMode] = useState<'auto' | 'fixed'>('auto')
  const [fixedWidth, setFixedWidth] = useState('2.50')
  const [remember, setRemember] = useState(initial.remember)
  const colsInputRef = useRef<HTMLInputElement>(null)
  const skipRestoreFocusOnCloseRef = useRef(false)
  const dialogRef = useModalDialog<HTMLDivElement>({
    open,
    onClose,
    shouldRestoreFocus: () => {
      if (skipRestoreFocusOnCloseRef.current) {
        skipRestoreFocusOnCloseRef.current = false
        return false
      }
      return true
    },
  })

  useEffect(() => {
    if (!open) return
    skipRestoreFocusOnCloseRef.current = false
    const current = getInitialDimensions()
    setColsInput(String(current.cols))
    setRowsInput(String(current.rows))
    setRemember(current.remember)
    // Reset the column-width mode each open so a temporary fixed choice from the
    // previous use is not silently carried over.
    setWidthMode('auto')
    setFixedWidth('2.50')

    // Re-focus the columns input on the next animation frame so SuperDoc's
    // ToolbarDropdown close handler (`focusTrigger`) cannot steal focus away.
    const focusFrame = requestAnimationFrame(() => {
      colsInputRef.current?.focus()
    })
    return () => {
      cancelAnimationFrame(focusFrame)
    }
  }, [open])

  if (!open) return null

  const parseSafeDimension = (raw: string, fallback: number, min: number, max: number): number => {
    const parsed = Number.parseInt(raw.trim(), 10)
    if (!Number.isFinite(parsed)) return fallback
    return Math.max(min, Math.min(max, parsed))
  }

  const stepCols = (delta: number) => {
    const current = parseSafeDimension(colsInput, 1, 1, 63)
    setColsInput(String(Math.max(1, Math.min(63, current + delta))))
  }

  const stepRows = (delta: number) => {
    const current = parseSafeDimension(rowsInput, 1, 1, 1000)
    setRowsInput(String(Math.max(1, Math.min(1000, current + delta))))
  }

  const handleConfirm = () => {
    const safeCols = parseSafeDimension(colsInput, 1, 1, 63)
    const safeRows = parseSafeDimension(rowsInput, 1, 1, 1000)
    if (remember) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ rows: safeRows, cols: safeCols }))
      } catch {
        // ignore
      }
    } else {
      try {
        localStorage.removeItem(STORAGE_KEY)
      } catch {
        // ignore
      }
    }
    const widthVal = widthMode === 'fixed' ? parseFixedWidth(fixedWidth) : undefined
    const inserted = onInsert(safeRows, safeCols, widthVal)
    if (inserted !== false) {
      skipRestoreFocusOnCloseRef.current = true
    }
    onClose()
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (isImeComposing(e)) return
    if (e.key === 'Enter') {
      if (e.target instanceof Element && e.target.closest('button')) return
      e.preventDefault()
      handleConfirm()
    }
  }

  return (
    <div
      className="fixed inset-0 z-[10080] flex items-center justify-center bg-black/40 backdrop-blur-[2px] dark:bg-black/60"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="w-[360px] rounded-xl border border-black/15 bg-white text-[#1f1f1f] shadow-2xl outline-none dark:border-white/15 dark:bg-[#1f1f1f] dark:text-[#f0f0f0]"
        role="dialog"
        aria-modal="true"
        aria-labelledby="word-insert-table-title"
      >
        {/* Title Bar */}
        <div className="flex h-11 items-center justify-between border-b border-black/10 px-4 dark:border-white/10">
          <span id="word-insert-table-title" className="text-[14px] font-medium tracking-wide">
            {texts.title}
          </span>
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center rounded-md text-black/60 hover:bg-black/5 hover:text-black dark:text-white/70 dark:hover:bg-white/10 dark:hover:text-white"
            onClick={onClose}
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Content */}
        <div className="space-y-4 p-4 text-[13px]">
          {/* Section: 表格尺寸 */}
          <div>
            <div className="mb-2 text-[13px] font-medium text-black/90 dark:text-white/90">
              {texts.tableSize}
            </div>
            <div className="space-y-2.5 pl-2">
              {/* 列数 */}
              <div className="flex items-center justify-between">
                <label htmlFor="word-insert-table-cols" className="text-black/80 dark:text-white/80">
                  {texts.columns}
                </label>
                <div className="flex h-7 w-28 items-center rounded border border-[#0067c0] bg-[#f8f9fa] px-2 focus-within:ring-1 focus-within:ring-[#0067c0] dark:bg-[#121212]">
                  <input
                    ref={colsInputRef}
                    id="word-insert-table-cols"
                    type="number"
                    min={1}
                    max={63}
                    value={colsInput}
                    onChange={(e) => setColsInput(e.target.value)}
                    onBlur={() => setColsInput(String(parseSafeDimension(colsInput, 1, 1, 63)))}
                    className="w-full bg-transparent text-left text-[13px] font-medium text-[#1f1f1f] outline-none dark:text-white"
                    autoFocus
                  />
                  <div className="flex flex-col text-black/50 dark:text-white/60">
                    <button
                      type="button"
                      className="hover:text-black dark:hover:text-white"
                      aria-label={`${texts.increase} ${texts.columns}`}
                      onClick={() => stepCols(1)}
                    >
                      <ChevronUp className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      className="hover:text-black dark:hover:text-white"
                      aria-label={`${texts.decrease} ${texts.columns}`}
                      onClick={() => stepCols(-1)}
                    >
                      <ChevronDown className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              </div>

              {/* 行数 */}
              <div className="flex items-center justify-between">
                <label htmlFor="word-insert-table-rows" className="text-black/80 dark:text-white/80">
                  {texts.rows}
                </label>
                <div className="flex h-7 w-28 items-center rounded border border-black/20 bg-[#f8f9fa] px-2 focus-within:border-[#0067c0] focus-within:ring-1 focus-within:ring-[#0067c0] dark:border-white/20 dark:bg-[#121212]">
                  <input
                    id="word-insert-table-rows"
                    type="number"
                    min={1}
                    max={1000}
                    value={rowsInput}
                    onChange={(e) => setRowsInput(e.target.value)}
                    onBlur={() => setRowsInput(String(parseSafeDimension(rowsInput, 1, 1, 1000)))}
                    className="w-full bg-transparent text-left text-[13px] font-medium text-[#1f1f1f] outline-none dark:text-white"
                  />
                  <div className="flex flex-col text-black/50 dark:text-white/60">
                    <button
                      type="button"
                      className="hover:text-black dark:hover:text-white"
                      aria-label={`${texts.increase} ${texts.rows}`}
                      onClick={() => stepRows(1)}
                    >
                      <ChevronUp className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      className="hover:text-black dark:hover:text-white"
                      aria-label={`${texts.decrease} ${texts.rows}`}
                      onClick={() => stepRows(-1)}
                    >
                      <ChevronDown className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Section: 列宽选择 */}
          <div>
            <div className="mb-2 text-[13px] font-medium text-black/90 dark:text-white/90">
              {texts.columnWidth}
            </div>
            <div className="space-y-2 pl-2">
              {/* 固定列宽 */}
              <div className="flex items-center gap-2">
                <input
                  id="word-width-fixed"
                  type="radio"
                  name="table-col-width"
                  checked={widthMode === 'fixed'}
                  onChange={() => setWidthMode('fixed')}
                  className="h-4 w-4 accent-[#0067c0]"
                />
                <label htmlFor="word-width-fixed" className="cursor-pointer text-black/80 dark:text-white/80">
                  {texts.fixedWidth}
                </label>
                <div className="ml-auto flex items-center gap-1.5">
                  <div className="flex h-7 w-20 items-center rounded border border-black/20 bg-[#f8f9fa] px-2 dark:border-white/20 dark:bg-[#121212]">
                    <input
                      type="text"
                      disabled={widthMode !== 'fixed'}
                      value={fixedWidth}
                      aria-label={texts.fixedWidth}
                      onChange={(e) => setFixedWidth(e.target.value)}
                      className="w-full bg-transparent text-left text-[12px] text-[#1f1f1f] outline-none disabled:opacity-40 dark:text-white"
                    />
                    <div className="flex flex-col text-black/50 dark:text-white/60">
                      <button
                        type="button"
                        disabled={widthMode !== 'fixed'}
                        className="hover:text-black disabled:opacity-30 dark:hover:text-white"
                        aria-label={`${texts.increase} ${texts.fixedWidth}`}
                        onClick={() => {
                          const v = parseFloat(fixedWidth) || 0
                          setFixedWidth((v + 0.1).toFixed(2))
                        }}
                      >
                        <ChevronUp className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={widthMode !== 'fixed'}
                        className="hover:text-black disabled:opacity-30 dark:hover:text-white"
                        aria-label={`${texts.decrease} ${texts.fixedWidth}`}
                        onClick={() => {
                          const v = parseFloat(fixedWidth) || 0
                          setFixedWidth(Math.max(0.1, v - 0.1).toFixed(2))
                        }}
                      >
                        <ChevronDown className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                  <span className="text-[12px] text-black/70 dark:text-white/70">{texts.cm}</span>
                </div>
              </div>

              {/* 自动列宽 */}
              <div className="flex items-center gap-2">
                <input
                  id="word-width-auto"
                  type="radio"
                  name="table-col-width"
                  checked={widthMode === 'auto'}
                  onChange={() => setWidthMode('auto')}
                  className="h-4 w-4 accent-[#0067c0]"
                />
                <label htmlFor="word-width-auto" className="cursor-pointer text-black/80 dark:text-white/80">
                  {texts.autoWidth}
                </label>
              </div>
            </div>
          </div>

          {/* Section: 记忆选项 */}
          <div className="pt-1">
            <label className="flex cursor-pointer items-center gap-2 text-black/80 dark:text-white/80">
              <input
                type="checkbox"
                checked={remember}
                onChange={(e) => setRemember(e.target.checked)}
                className="h-4 w-4 rounded accent-[#0067c0]"
              />
              <span>{texts.remember}</span>
            </label>
          </div>
        </div>

        {/* Footer Buttons */}
        <div className="flex items-center justify-end gap-2.5 border-t border-black/10 px-4 py-3 dark:border-white/10">
          <button
            type="button"
            className="h-8 min-w-[72px] rounded-[6px] bg-[#0067c0] px-4 text-[13px] font-medium text-white hover:bg-[#005a9e] active:bg-[#004e8a]"
            onClick={handleConfirm}
          >
            {texts.ok}
          </button>
          <button
            type="button"
            className="h-8 min-w-[72px] rounded-[6px] border border-black/15 bg-black/[0.04] px-4 text-[13px] text-[#1f1f1f] hover:bg-black/[0.08] active:bg-black/[0.12] dark:border-white/15 dark:bg-white/[0.06] dark:text-white dark:hover:bg-white/10 dark:active:bg-white/15"
            onClick={onClose}
          >
            {texts.cancel}
          </button>
        </div>
      </div>
    </div>
  )
}
