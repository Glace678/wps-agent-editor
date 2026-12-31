import { memo, useEffect, useRef, useState } from 'react'
import {
  loadProviderLogoAsset,
  resolveProviderLogoAsset,
  type ProviderLogoAsset,
  type ProviderLogoContrastTone,
} from '@/lib/provider-logos'

function getContrastSurfaceClassName(contrastTone?: ProviderLogoContrastTone): string {
  if (contrastTone === 'light-surface') {
    return 'dark:bg-white/90 dark:p-[2px]'
  }
  if (contrastTone === 'dark-surface') {
    return 'bg-slate-900/90 p-[2px] dark:bg-transparent dark:p-0'
  }
  if (contrastTone === 'neutral-surface') {
    return 'dark:bg-slate-500 dark:p-[2px]'
  }
  return ''
}

export interface ProviderLogoProps {
  providerId: string
  providerName?: string
  className?: string
  title?: string
  decorative?: boolean
}

const LOGO_VIEWPORT_ROOT_MARGIN = '200px 0px'

interface SharedObserverPool {
  observer: IntersectionObserver
  callbacks: Map<Element, () => void>
}

let cachedObserverCtor: typeof IntersectionObserver | null = null
let viewportObserverPool: SharedObserverPool | null = null
let rootObserverPools = new WeakMap<Element, SharedObserverPool>()

function resetPoolsIfObserverChanged(ctor: typeof IntersectionObserver) {
  if (cachedObserverCtor === ctor) return
  cachedObserverCtor = ctor
  viewportObserverPool = null
  rootObserverPools = new WeakMap<Element, SharedObserverPool>()
}

function findScrollRoot(element: Element): Element | null {
  const radixViewport = element.closest?.('[data-radix-scroll-area-viewport]')
  if (radixViewport) return radixViewport
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return null
  }
  let parent = element.parentElement
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const { overflowY } = window.getComputedStyle(parent)
    if (overflowY === 'auto' || overflowY === 'scroll') {
      return parent
    }
    parent = parent.parentElement
  }
  return null
}

function observeLogoVisibility(element: Element, onVisible: () => void): (() => void) | null {
  if (typeof IntersectionObserver === 'undefined') return null
  resetPoolsIfObserverChanged(IntersectionObserver)

  const root = findScrollRoot(element)
  let pool = root ? rootObserverPools.get(root) ?? null : viewportObserverPool

  if (!pool) {
    const callbacks = new Map<Element, () => void>()
    let observer: IntersectionObserver
    try {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting && entry.intersectionRatio <= 0) continue
            const cb = callbacks.get(entry.target)
            if (cb) {
              callbacks.delete(entry.target)
              observer.unobserve(entry.target)
              cb()
            }
          }
          if (callbacks.size === 0) {
            observer.disconnect()
            if (root) {
              if (rootObserverPools.get(root) === pool) rootObserverPools.delete(root)
            } else if (viewportObserverPool === pool) {
              viewportObserverPool = null
            }
          }
        },
        { root, rootMargin: LOGO_VIEWPORT_ROOT_MARGIN },
      )
    } catch {
      return null
    }
    pool = { observer, callbacks }
    if (root) {
      rootObserverPools.set(root, pool)
    } else {
      viewportObserverPool = pool
    }
  }

  pool.callbacks.set(element, onVisible)
  pool.observer.observe(element)

  const activePool = pool
  return () => {
    if (activePool.callbacks.delete(element)) {
      activePool.observer.unobserve(element)
    }
    if (activePool.callbacks.size === 0) {
      activePool.observer.disconnect()
      if (root) {
        if (rootObserverPools.get(root) === activePool) rootObserverPools.delete(root)
      } else if (viewportObserverPool === activePool) {
        viewportObserverPool = null
      }
    }
  }
}

function providerInitials(providerName: string): string {
  const words = providerName.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return `${words[0][0]}${words[1][0]}`.toUpperCase()
}

export const ProviderLogo = memo(function ProviderLogo({
  providerId,
  providerName = providerId,
  className = 'h-5 w-5',
  title,
  decorative = false,
}: ProviderLogoProps) {
  const logoKey = `${providerId}\0${providerName}`
  const cached = resolveProviderLogoAsset(providerId, providerName)
  const [loadedState, setLoadedState] = useState<{
    key: string
    asset: ProviderLogoAsset
  } | null>(null)
  const placeholderRef = useRef<HTMLSpanElement | null>(null)

  const asset = cached ?? (loadedState?.key === logoKey ? loadedState.asset : undefined)

  useEffect(() => {
    if (asset) return

    let cancelled = false
    const startLoad = () => {
      if (cancelled) return
      const syncAsset = resolveProviderLogoAsset(providerId, providerName)
      if (syncAsset) {
        setLoadedState({ key: logoKey, asset: syncAsset })
        return
      }
      void loadProviderLogoAsset(providerId, providerName).then((next) => {
        if (!cancelled && next) {
          setLoadedState({ key: logoKey, asset: next })
        }
      })
    }

    const element = placeholderRef.current
    const unobserve = element ? observeLogoVisibility(element, startLoad) : null
    if (!unobserve) {
      startLoad()
      return () => {
        cancelled = true
      }
    }

    return () => {
      cancelled = true
      unobserve()
    }
  }, [asset, logoKey, providerId, providerName])

  const label = title || providerName

  if (asset?.kind === 'image') {
    const contrastClassName = getContrastSurfaceClassName(asset.contrastTone)
    const imgClassName = contrastClassName
      ? `block shrink-0 object-contain ${contrastClassName} ${className}`
      : `block shrink-0 object-contain ${className}`
    return (
      <img
        alt={decorative ? '' : label}
        aria-hidden={decorative || undefined}
        className={imgClassName}
        role={decorative ? undefined : 'img'}
        src={asset.url}
        title={title}
      />
    )
  }

  return (
    <span
      ref={placeholderRef}
      aria-hidden={decorative || undefined}
      aria-label={decorative ? undefined : label}
      className={`inline-flex shrink-0 items-center justify-center rounded-md bg-muted text-[9px] font-semibold text-muted-foreground ${className}`}
      role={decorative ? undefined : 'img'}
      title={title}
    >
      {providerInitials(providerName)}
    </span>
  )
})
