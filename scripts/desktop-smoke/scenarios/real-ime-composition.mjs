import { createScenarioIsolation } from '../lib/isolation.mjs'
import {
  assertCondition,
  createPendingRealDeviceCheck,
  sleep,
  waitForCondition,
} from '../lib/webdriver.mjs'

export const SCENARIO_ID = 'real-ime-composition'
export const IME_COMPOSITION_END_GRACE_MS = 50
const POST_GRACE_WAIT_MS = 120

export const SCENARIO_METADATA = {
  id: SCENARIO_ID,
  prGroup: 'PR-D',
  riskPriority: 4,
  title: 'Real IME composition sequence and 50ms post-compositionend grace window',
  description:
    'Exercises real WebKitGTK/X11 IME composition events (compositionstart -> compositionupdate -> compositionend) in TextEditor FindBar without relying solely on synthetic keyCode: 229, asserting trailing Enter/Escape within src/lib/ime.ts 50ms grace window are guarded while subsequent Enter/Escape after the grace window execute normally.',
  covers: [
    'src/lib/ime.ts:14',
    'src/lib/ime.ts:167-302',
    'tests/e2e/ime-composition-guard.spec.ts',
  ],
  requiresDisplay: true,
  pendingRealDeviceChecks: [
    createPendingRealDeviceCheck({
      id: 'windows-webview2-microsoft-pinyin-ime',
      platform: 'windows',
      webview: 'WebView2',
      status: 'windows-webview2-pending',
      symbols: ['IME_COMPOSITION_END_GRACE_MS', 'isImeComposing'],
      reason: 'Windows Microsoft Pinyin IME composition ordering and trailing keydown timing in WebView2 require verification on a real Windows host.',
    }),
    createPendingRealDeviceCheck({
      id: 'macos-wkwebview-cjk-ime',
      platform: 'macos',
      webview: 'WKWebView',
      status: 'macos-wkwebview-pending',
      symbols: ['IME_COMPOSITION_END_GRACE_MS', 'ensureImeCompositionTracking'],
      reason: 'macOS native Chinese/Japanese IME trailing Enter/Escape delivery after compositionend in WKWebView requires verification on a real macOS host.',
    }),
  ],
}

export async function runScenario(harness, options = {}) {
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  const isolation = createScenarioIsolation(SCENARIO_ID, {
    baseTempDir: options.baseTempDir,
    keepTempDir: options.keepTempDir === true,
  })

  const assertions = []
  let session = null

  try {
    const fixtureContent = '测试一\n测试二\n测试三\n'
    const documentPath = isolation.writeWorkspaceFixture('ime-real-composition.txt', fixtureContent)

    session = await harness.launch({
      scenarioId: SCENARIO_ID,
      args: [documentPath],
      env: isolation.env,
      isolation,
    })

    await waitForCondition(
      async () => {
        const ready = await session.evaluate(`() => {
          const textarea = document.querySelector('textarea');
          return Boolean(textarea && textarea.value.includes('测试一'));
        }`)
        return ready === true
      },
      { timeoutMs: options.timeoutMs ?? 20_000, label: 'IME fixture document load' },
    )

    const traceResult = await session.evaluate(
      `(params) => {
        if (typeof window.__WAE_SMOKE_RUN_REAL_IME_SEQUENCE__ === 'function') {
          return window.__WAE_SMOKE_RUN_REAL_IME_SEQUENCE__(params);
        }
        throw new Error('Real IME composition sequence driver unavailable in container session');
      }`,
      {
        targetSelector: '[data-testid="text-find-input"]',
        composedText: '测试',
        graceWindowMs: IME_COMPOSITION_END_GRACE_MS,
        postGraceWaitMs: POST_GRACE_WAIT_MS,
      },
    )

    assertCondition(
      traceResult && Array.isArray(traceResult.events),
      'IME sequence must return recorded composition event trace',
    )

    const eventTypes = traceResult.events.map((item) => item.type)
    const startIdx = eventTypes.indexOf('compositionstart')
    const updateIdx = eventTypes.indexOf('compositionupdate')
    const endIdx = eventTypes.indexOf('compositionend')
    assertCondition(
      startIdx >= 0 && updateIdx > startIdx && endIdx > updateIdx,
      `Expected ordered compositionstart -> compositionupdate -> compositionend, got [${eventTypes.join(', ')}]`,
    )
    assertCondition(
      traceResult.reliesSolelyOnSyntheticKeyCode229 === false,
      'Real IME verification must not rely solely on synthetic keyCode: 229',
    )
    assertions.push({
      name: 'real-composition-event-sequence-observed',
      passed: true,
      detail: `events=${eventTypes.join('->')}`,
    })

    assertCondition(
      typeof traceResult.withinGraceElapsedMs === 'number'
        && traceResult.withinGraceElapsedMs >= 0
        && traceResult.withinGraceElapsedMs <= IME_COMPOSITION_END_GRACE_MS,
      `Within-grace check must execute within ${IME_COMPOSITION_END_GRACE_MS}ms, got ${traceResult.withinGraceElapsedMs}ms`,
    )
    assertCondition(
      traceResult.enterGuardedWithinGrace === true,
      'Trailing Enter within 50ms post-compositionend grace window must be guarded',
    )
    assertCondition(
      traceResult.escapeGuardedWithinGrace === true,
      'Trailing Escape within 50ms post-compositionend grace window must be guarded',
    )
    assertCondition(
      traceResult.findBarVisibleWithinGrace === true,
      'FindBar must remain open when trailing Escape fires inside 50ms grace window',
    )
    assertions.push({
      name: 'post-compositionend-50ms-grace-window-guarded',
      passed: true,
      detail: `elapsed=${traceResult.withinGraceElapsedMs}ms, enterGuarded=true, escapeGuarded=true`,
    })

    if (traceResult.afterGraceElapsedMs === undefined) {
      await sleep(POST_GRACE_WAIT_MS)
    }

    assertCondition(
      typeof traceResult.afterGraceElapsedMs === 'number'
        && traceResult.afterGraceElapsedMs > IME_COMPOSITION_END_GRACE_MS,
      `Post-grace check must execute after ${IME_COMPOSITION_END_GRACE_MS}ms, got ${traceResult.afterGraceElapsedMs}ms`,
    )
    assertCondition(
      traceResult.enterExecutedAfterGrace === true,
      'Enter after 50ms grace window must execute FindBar navigation normally',
    )
    assertCondition(
      traceResult.escapeClosedFindBarAfterGrace === true,
      'Escape after 50ms grace window must close FindBar normally',
    )
    assertions.push({
      name: 'post-grace-enter-and-escape-unblocked',
      passed: true,
      detail: `elapsed=${traceResult.afterGraceElapsedMs}ms, enterExecuted=true, escapeClosed=true`,
    })

    return {
      id: SCENARIO_ID,
      prGroup: SCENARIO_METADATA.prGroup,
      riskPriority: SCENARIO_METADATA.riskPriority,
      status: 'passed',
      platform: process.platform,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      isolationDir: isolation.rootDir,
      assertions,
      backendProof: {
        fixturePath: documentPath,
        graceWindowMs: IME_COMPOSITION_END_GRACE_MS,
        observedEventSequence: eventTypes,
        withinGraceElapsedMs: traceResult.withinGraceElapsedMs,
        afterGraceElapsedMs: traceResult.afterGraceElapsedMs,
        containerAlive: await session.isAlive(),
      },
      pendingRealDeviceChecks: SCENARIO_METADATA.pendingRealDeviceChecks,
    }
  } finally {
    if (session) {
      await session.close()
    }
    isolation.cleanup()
  }
}
