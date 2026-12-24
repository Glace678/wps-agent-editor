import { mkdir, writeFile } from 'node:fs/promises'
import {
  test as base, expect, type ConsoleMessage, type Page, type Request, type Response,
} from '@playwright/test'

export { expect, type Page }

type Signal = 'pageError' | 'consoleError' | 'requestFailed' | 'httpError'
type Totals = Record<Signal, number>

function safePath(address: string) {
  if (!URL.canParse(address)) return '[invalid URL]'
  const url = new URL(address)
  return ['http:', 'https:'].includes(url.protocol) ? url.origin + url.pathname : url.protocol
}

// Record every test, including negative scenarios, without net logs, headers,
// query strings or fixtures. Count all events; cap only the diagnostic text.
export const test = base.extend<{ runtimeSignals: Totals }>({
  runtimeSignals: [async ({ page }, use, info) => {
    const totals: Totals = { pageError: 0, consoleError: 0, requestFailed: 0, httpError: 0 }
    const sample: { kind: Signal; message: string }[] = []
    const record = (kind: Signal, detail: string) => {
      totals[kind]++
      if (sample.length < 80) {
        const scrubbed = detail.replace(/https?:\/\/[^\s"'<>]+/g, safePath).replace(/\b(?:data|blob):\S+/g, '[local data]')
        sample.push({ kind, message: scrubbed.slice(0, 350) })
      }
    }
    const onPage = (error: Error) => record('pageError', error.message)
    const onConsole = (message: ConsoleMessage) => {
      if (message.type() === 'error') record('consoleError', message.text())
    }
    const onRequest = (request: Request) =>
      record('requestFailed', safePath(request.url()) + ' ' + (request.failure()?.errorText ?? 'unknown'))
    const onResponse = (response: Response) => {
      if (response.status() >= 400) record('httpError', response.status() + ' ' + safePath(response.url()))
    }
    page.on('pageerror', onPage).on('console', onConsole).on('requestfailed', onRequest).on('response', onResponse)
    try {
      await use(totals)
    } finally {
      page.off('pageerror', onPage).off('console', onConsole).off('requestfailed', onRequest).off('response', onResponse)
      const path = info.outputPath('runtime-signals.json')
      await mkdir(info.outputDir, { recursive: true })
      await writeFile(path, JSON.stringify({ test: info.title, strict: true, totals, sample }, null, 2))
      await info.attach('runtime-signals', { path, contentType: 'application/json' })
      // A negative test should verify a handled user-facing failure, not
      // buy a blanket exemption from unexpected browser or transport errors.
      expect(totals, JSON.stringify(sample)).toEqual({
        pageError: 0, consoleError: 0, requestFailed: 0, httpError: 0,
      })
    }
  }, { auto: true }],
})
