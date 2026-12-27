import { useEffect, useState } from 'react'
import {
  loadProviderLogoAsset,
  resolveProviderLogoAsset,
  type ProviderLogoAsset,
} from '@/lib/provider-logos'

export interface ProviderLogoProps {
  providerId: string
  providerName?: string
  className?: string
  title?: string
  decorative?: boolean
}

function providerInitials(providerName: string): string {
  const words = providerName.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return `${words[0][0]}${words[1][0]}`.toUpperCase()
}

export function ProviderLogo({
  providerId,
  providerName = providerId,
  className = 'h-5 w-5',
  title,
  decorative = false,
}: ProviderLogoProps) {
  const cached = resolveProviderLogoAsset(providerId, providerName)
  const [loaded, setLoaded] = useState<ProviderLogoAsset | undefined>(cached)
  const logoKey = `${providerId}\0${providerName}`
  const [failedLogoKey, setFailedLogoKey] = useState<string | null>(null)
  const hasImageError = failedLogoKey === logoKey

  useEffect(() => {
    setFailedLogoKey(null)
    const syncAsset = resolveProviderLogoAsset(providerId, providerName)
    if (syncAsset) {
      setLoaded(syncAsset)
      return
    }
    let cancelled = false
    setLoaded(undefined)
    void loadProviderLogoAsset(providerId, providerName).then((next) => {
      if (!cancelled && next) setLoaded(next)
    })
    return () => {
      cancelled = true
    }
  }, [providerId, providerName])

  const asset = cached ?? loaded
  const label = title || providerName

  if (asset?.kind === 'image' && !hasImageError) {
    return (
      <img
        alt={decorative ? '' : label}
        aria-hidden={decorative || undefined}
        className={`block shrink-0 object-contain ${className}`}
        decoding="async"
        loading="lazy"
        onError={() => setFailedLogoKey(logoKey)}
        role={decorative ? undefined : 'img'}
        src={asset.url}
        title={title}
      />
    )
  }

  return (
    <span
      aria-hidden={decorative || undefined}
      aria-label={decorative ? undefined : label}
      className={`inline-flex shrink-0 items-center justify-center rounded-md bg-muted text-[9px] font-semibold text-muted-foreground ${className}`}
      role={decorative ? undefined : 'img'}
      title={title}
    >
      {providerInitials(providerName)}
    </span>
  )
}
