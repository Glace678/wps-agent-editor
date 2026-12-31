import { Suspense, lazy, useEffect, useState } from 'react'
import { usePanelStore } from '@/stores/panel.store'

type BottomPanelBodyModule = typeof import('./BottomPanelBody')

let bottomPanelBodyPromise: Promise<BottomPanelBodyModule> | null = null

function loadBottomPanelBody(): Promise<BottomPanelBodyModule> {
  if (!bottomPanelBodyPromise) {
    bottomPanelBodyPromise = import('./BottomPanelBody').catch((error: unknown) => {
      bottomPanelBodyPromise = null
      throw error
    })
  }
  return bottomPanelBodyPromise
}

const BottomPanelBody = lazy(() =>
  loadBottomPanelBody().then((mod) => ({ default: mod.BottomPanelBody })),
)

const HIDDEN_PLACEHOLDER = (
  <div
    className="hidden shrink-0 flex-col border-t bg-card text-foreground"
    style={{ height: 0, maxHeight: 0 }}
    data-testid="bottom-panel"
  />
)

export function BottomPanel() {
  const open = usePanelStore((state) => state.open)
  const [hasActivated, setHasActivated] = useState(open)

  useEffect(() => {
    if (open && !hasActivated) {
      setHasActivated(true)
    }
  }, [open, hasActivated])

  if (!hasActivated && !open) {
    return HIDDEN_PLACEHOLDER
  }

  return (
    <Suspense fallback={HIDDEN_PLACEHOLDER}>
      <BottomPanelBody />
    </Suspense>
  )
}
