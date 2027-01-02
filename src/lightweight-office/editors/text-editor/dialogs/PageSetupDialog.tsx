import { Fragment, useState } from 'react'
import { isImeComposing } from '@/lib/ime'
import { NotepadModal } from '../../../components/NotepadModal'
import { dialogButtonClass, inputClass, primaryDialogButtonClass } from '../dialog-styles'

import type { NotepadOrientation, NotepadPageSetup, NotepadPageSize } from '../print'

export type { NotepadOrientation, NotepadPageSetup, NotepadPageSize }

const MARGIN_MIN = 5
const MARGIN_MAX = 50
const MARGIN_SIDES = ['top', 'bottom', 'left', 'right'] as const

type MarginSide = (typeof MARGIN_SIDES)[number]

function clampMargin(value: number): number {
  return Math.max(MARGIN_MIN, Math.min(MARGIN_MAX, value))
}

export function resolveMarginValue(raw: string, fallback: number): number {
  const safeFallback = Number.isFinite(fallback) ? clampMargin(fallback) : MARGIN_MIN
  const trimmed = raw.trim()
  if (trimmed === '') {
    return safeFallback
  }
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) {
    return safeFallback
  }
  return clampMargin(parsed)
}

export function PageSetupDialog({
  title,
  cancelLabel,
  confirmLabel,
  labels,
  pageSetup,
  onChange,
  onClose,
}: {
  title: string
  cancelLabel: string
  confirmLabel: string
  labels: {
    paperSize: string
    orientation: string
    portrait: string
    landscape: string
    marginTop: string
    marginBottom: string
    marginLeft: string
    marginRight: string
    header: string
    footer: string
  }
  pageSetup: NotepadPageSetup
  onChange: (next: NotepadPageSetup) => void
  onClose: () => void
}) {
  const [draft, setDraft] = useState<NotepadPageSetup>(() => ({
    ...pageSetup,
    margins: { ...pageSetup.margins },
  }))
  const [marginInputs, setMarginInputs] = useState<Record<MarginSide, string>>(() => ({
    top: String(pageSetup.margins.top),
    bottom: String(pageSetup.margins.bottom),
    left: String(pageSetup.margins.left),
    right: String(pageSetup.margins.right),
  }))

  const marginLabels: Record<MarginSide, string> = {
    top: labels.marginTop,
    bottom: labels.marginBottom,
    left: labels.marginLeft,
    right: labels.marginRight,
  }

  const patchDraft = (patchValue: Partial<NotepadPageSetup>) => {
    setDraft((prev) => ({ ...prev, ...patchValue }))
  }

  const handleMarginBlur = (side: MarginSide) => {
    const resolved = resolveMarginValue(marginInputs[side], draft.margins[side])
    setDraft((prev) => ({
      ...prev,
      margins: {
        ...prev.margins,
        [side]: resolved,
      },
    }))
    setMarginInputs((prev) => ({
      ...prev,
      [side]: String(resolved),
    }))
  }

  const handleConfirm = () => {
    const nextMargins: NotepadPageSetup['margins'] = {
      top: resolveMarginValue(marginInputs.top, draft.margins.top),
      bottom: resolveMarginValue(marginInputs.bottom, draft.margins.bottom),
      left: resolveMarginValue(marginInputs.left, draft.margins.left),
      right: resolveMarginValue(marginInputs.right, draft.margins.right),
    }
    onChange({
      ...draft,
      margins: nextMargins,
    })
    onClose()
  }

  return (
    <NotepadModal title={title} onClose={onClose}>
      <form
        noValidate
        onKeyDown={(event) => {
          if (event.key === 'Enter' && isImeComposing(event)) {
            event.preventDefault()
          }
        }}
        onSubmit={(event) => {
          event.preventDefault()
          handleConfirm()
        }}
      >
        <div className="grid grid-cols-[100px_1fr] items-center gap-3 text-[13px]">
          <label htmlFor="notepad-page-size">{labels.paperSize}</label>
          <select
            id="notepad-page-size"
            className={inputClass}
            value={draft.size}
            onChange={(event) => patchDraft({ size: event.target.value as NotepadPageSize })}
          >
            <option value="A4">A4</option>
            <option value="Letter">Letter</option>
          </select>
          <label htmlFor="notepad-orientation">{labels.orientation}</label>
          <select
            id="notepad-orientation"
            className={inputClass}
            value={draft.orientation}
            onChange={(event) => patchDraft({ orientation: event.target.value as NotepadOrientation })}
          >
            <option value="portrait">{labels.portrait}</option>
            <option value="landscape">{labels.landscape}</option>
          </select>
          {MARGIN_SIDES.map((side) => (
            <Fragment key={side}>
              <label htmlFor={`notepad-margin-${side}`}>{marginLabels[side]}</label>
              <input
                id={`notepad-margin-${side}`}
                type="number"
                min={MARGIN_MIN}
                max={MARGIN_MAX}
                className={inputClass}
                value={marginInputs[side]}
                onChange={(event) => {
                  const nextRaw = event.target.value
                  setMarginInputs((prev) => ({
                    ...prev,
                    [side]: nextRaw,
                  }))
                }}
                onBlur={() => handleMarginBlur(side)}
              />
            </Fragment>
          ))}
          <label htmlFor="notepad-print-header">{labels.header}</label>
          <input
            id="notepad-print-header"
            className={inputClass}
            value={draft.header}
            onChange={(event) => patchDraft({ header: event.target.value })}
          />
          <label htmlFor="notepad-print-footer">{labels.footer}</label>
          <input
            id="notepad-print-footer"
            className={inputClass}
            value={draft.footer}
            onChange={(event) => patchDraft({ footer: event.target.value })}
          />
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className={dialogButtonClass} onClick={onClose}>{cancelLabel}</button>
          <button type="submit" className={primaryDialogButtonClass}>{confirmLabel}</button>
        </div>
      </form>
    </NotepadModal>
  )
}
