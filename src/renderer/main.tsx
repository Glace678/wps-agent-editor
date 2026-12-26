import React from 'react'
import ReactDOM from 'react-dom/client'
import App from '@/App'
import '@/index.css'
import '@/lightweight-office/editors/pdf-print.css'
import { ensureLocaleLoaded, isLocaleLoaded } from '@/lib/i18n/locale-loader'
import { initializeLanguage } from '@/lib/i18n/runtime'
import { applyDocumentTheme, syncNativeThemePreference } from '@/lib/theme'
import { AppErrorBoundary } from '@/components/ErrorBoundary'

// 白屏排查依据：未捕获异常与 promise 拒绝统一落到控制台，
// 现场只需打开 DevTools 即可拿到堆栈。
// Installed before theme/language startup reads so a storage failure during
// initialization is still captured instead of aborting the boot sequence.
window.addEventListener('error', (event) => {
  console.error('[renderer] uncaught error:', event.error ?? event.message)
})
window.addEventListener('unhandledrejection', (event) => {
  console.error('[renderer] unhandled rejection:', event.reason)
})

// Apply the resolved light/dark class synchronously before first React paint to
// eliminate any white flash when booting in dark mode.
applyDocumentTheme()
syncNativeThemePreference()

const initialLanguage = initializeLanguage()

function mountApp(): void {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </React.StrictMode>,
  )
}

if (isLocaleLoaded(initialLanguage)) {
  mountApp()
} else {
  void ensureLocaleLoaded(initialLanguage).finally(mountApp)
}
