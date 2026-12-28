export type XlsxConvertModule = Pick<
  typeof import('./xlsx-convert'),
  'xlsxBufferToSheetsWithMetadata' | 'sheetsToXlsxBuffer'
>

export type XlsxConvertImporter = () => Promise<XlsxConvertModule>

/**
 * Creates a cached single-flight loader for the XLSX codec module.
 *
 * Designed as the single adapter boundary for XLSX import/export so a future
 * Web Worker client can replace the underlying importer without changing
 * editor call sites or re-splitting bundles.
 *
 * Rejections clear the cached promise before rethrowing so transient load
 * failures propagate unmodified and subsequent attempts can retry.
 */
export function createXlsxConvertLoader(
  importer: XlsxConvertImporter,
): () => Promise<XlsxConvertModule> {
  let cachedPromise: Promise<XlsxConvertModule> | null = null

  return () => {
    if (cachedPromise !== null) {
      return cachedPromise
    }

    let rawPromise: Promise<XlsxConvertModule>
    try {
      rawPromise = importer()
    } catch (error: unknown) {
      return Promise.reject(error)
    }

    const pending = rawPromise.catch((error: unknown) => {
      if (cachedPromise === pending) {
        cachedPromise = null
      }
      throw error
    })

    cachedPromise = pending
    return pending
  }
}

export const loadXlsxConvert = createXlsxConvertLoader(() => import('./xlsx-convert'))
