import * as React from 'react'

export type LiveFeedbackVariant = 'error' | 'status'
export type LiveFeedbackElement = 'div' | 'p' | 'span'

export interface LiveFeedbackProps extends Omit<React.HTMLAttributes<HTMLElement>, 'role'> {
  /** 'error' announces immediately via role="alert"; 'status' announces politely via role="status" + aria-live="polite". */
  variant: LiveFeedbackVariant
  /** Underlying semantic element to preserve caller layout without wrapper bloat. */
  as?: LiveFeedbackElement
}

export function LiveFeedback({
  variant,
  as: Component = 'div',
  'aria-live': ariaLive,
  ...props
}: LiveFeedbackProps) {
  if (variant === 'error') {
    return (
      <Component
        {...props}
        role="alert"
        aria-live={ariaLive}
      />
    )
  }

  return (
    <Component
      {...props}
      role="status"
      aria-live={ariaLive ?? 'polite'}
    />
  )
}
