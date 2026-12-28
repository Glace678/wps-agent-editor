import * as React from 'react'

export interface ListboxTriggerButtonProps
  extends Omit<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    'type' | 'aria-haspopup' | 'aria-expanded' | 'aria-label'
  > {
  /** Required localized accessible name for the listbox dropdown trigger. */
  label: string
  /** Whether the controlled listbox popup is currently expanded. */
  expanded: boolean
  /** Optional handler invoked on ArrowDown when the listbox is closed and trigger is enabled. */
  onOpenFromKeyboard?: () => void
}

export const ListboxTriggerButton = React.forwardRef<HTMLButtonElement, ListboxTriggerButtonProps>(
  ({ label, expanded, onOpenFromKeyboard, onKeyDown, disabled, ...props }, ref) => {
    const ariaDisabled = props['aria-disabled']
    const isDisabled = Boolean(disabled) || ariaDisabled === true || ariaDisabled === 'true'

    const handleKeyDown: React.KeyboardEventHandler<HTMLButtonElement> = (event) => {
      onKeyDown?.(event)
      if (event.defaultPrevented) return
      if (!expanded && !isDisabled && event.key === 'ArrowDown' && onOpenFromKeyboard) {
        event.preventDefault()
        onOpenFromKeyboard()
      }
    }

    return (
      <button
        ref={ref}
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={expanded}
        onKeyDown={handleKeyDown}
        {...props}
      />
    )
  },
)
ListboxTriggerButton.displayName = 'ListboxTriggerButton'
