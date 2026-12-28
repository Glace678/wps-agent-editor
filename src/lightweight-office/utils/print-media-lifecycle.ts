export interface PrintMediaLifecycleHandlers {
  onEnterPrint?: () => void
  onExitPrint: () => void
}

export function isPrintMediaActive(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('print').matches
  } catch {
    return false
  }
}

export function bindPrintMediaLifecycle(handlers: PrintMediaLifecycleHandlers): () => void {
  const { onEnterPrint, onExitPrint } = handlers
  const onBeforePrint = onEnterPrint ? () => onEnterPrint() : null
  const onAfterPrint = () => onExitPrint()

  const printMediaQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('print')
    : null

  const onPrintMediaChange = (event: MediaQueryListEvent) => {
    if (event.matches) {
      onEnterPrint?.()
    } else {
      onExitPrint()
    }
  }

  if (onBeforePrint) {
    window.addEventListener('beforeprint', onBeforePrint)
  }
  window.addEventListener('afterprint', onAfterPrint)
  printMediaQuery?.addEventListener?.('change', onPrintMediaChange)

  if (onEnterPrint && printMediaQuery?.matches) {
    onEnterPrint()
  }

  let unbound = false
  return () => {
    if (unbound) return
    unbound = true
    if (onBeforePrint) {
      window.removeEventListener('beforeprint', onBeforePrint)
    }
    window.removeEventListener('afterprint', onAfterPrint)
    printMediaQuery?.removeEventListener?.('change', onPrintMediaChange)
  }
}
