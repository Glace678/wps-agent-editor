import { zhCN } from './locales/zh-CN'
import type { LanguageCode, Translation } from './types'

const loadedTranslations: Partial<Record<LanguageCode, Translation>> = {
  'zh-CN': zhCN,
}

const localeLoaders: Partial<Record<LanguageCode, () => Promise<Translation>>> = {
  en: () => import('./locales/en').then((mod) => mod.en),
  ja: () => import('./locales/ja').then((mod) => mod.ja),
  es: () => import('./locales/es').then((mod) => mod.es),
  pt: () => import('./locales/pt').then((mod) => mod.pt),
  de: () => import('./locales/de').then((mod) => mod.de),
  fr: () => import('./locales/fr').then((mod) => mod.fr),
  ru: () => import('./locales/ru').then((mod) => mod.ru),
  ar: () => import('./locales/ar').then((mod) => mod.ar),
}

const pendingLoads = new Map<LanguageCode, Promise<Translation>>()

export function registerTranslations(
  entries: Partial<Record<LanguageCode, Translation>>,
): void {
  for (const [code, translation] of Object.entries(entries) as Array<
    [LanguageCode, Translation | undefined]
  >) {
    if (translation) {
      loadedTranslations[code] = translation
    }
  }
}

export function getLoadedTranslation(code: LanguageCode): Translation | undefined {
  return loadedTranslations[code]
}

export function getFallbackTranslation(): Translation {
  return loadedTranslations['zh-CN'] ?? zhCN
}

export function isLocaleLoaded(code: LanguageCode): boolean {
  return loadedTranslations[code] !== undefined
}

export async function ensureLocaleLoaded(code: LanguageCode): Promise<Translation> {
  const existing = loadedTranslations[code]
  if (existing) return existing

  const inFlight = pendingLoads.get(code)
  if (inFlight) return inFlight

  const loader = localeLoaders[code]
  if (!loader) return getFallbackTranslation()

  const loadPromise = loader()
    .then((translation) => {
      loadedTranslations[code] = translation
      return translation
    })
    .catch((error) => {
      console.error(`[i18n] Failed to load locale "${code}"`, error)
      return getFallbackTranslation()
    })
    .finally(() => {
      pendingLoads.delete(code)
    })

  pendingLoads.set(code, loadPromise)
  return loadPromise
}
