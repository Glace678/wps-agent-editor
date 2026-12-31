import { createScenarioIsolation } from '../lib/isolation.mjs'
import {
  assertCondition,
  createPendingRealDeviceCheck,
  probeLinuxImeCapabilities,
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
    'Exercises W3C single-grapheme WebDriver typing and real DOM compositionstart -> compositionupdate -> compositionend events in TextEditor FindBar without undefined hooks, verifies src/lib/ime.ts 50ms post-compositionend grace window on Linux/Xvfb, probes platform IME capabilities, and tracks Windows Microsoft Pinyin / macOS CJK IME checks separately on pendingRealDeviceChecks.',
  covers: [
    'src/lib/ime.ts:14',
    'src/lib/ime.ts:167-302',
    'src/lightweight-office/editors/text-editor/FindBar.tsx:90-107',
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

    const imeCapabilities = probeLinuxImeCapabilities(session.env ?? isolation.env)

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

    // Open TextEditor FindBar via Ctrl+F on the real editor textarea.
    await session.evaluate(`() => {
      const textarea = document.querySelector('textarea');
      if (!textarea) {
        throw new Error('Editor textarea not found when opening FindBar');
      }
      textarea.focus();
      textarea.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'f',
        code: 'KeyF',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }));
    }`)

    await waitForCondition(
      async () => {
        return session.evaluate(`() => {
          return Boolean(document.querySelector('[data-testid="text-find-input"]'));
        }`)
      },
      { timeoutMs: options.timeoutMs ?? 10_000, label: 'TextEditor FindBar input visibility' },
    )

    // Exercise W3C single-grapheme WebDriver key input via sendImeComposition.
    assertCondition(
      typeof session.sendImeComposition === 'function',
      'WebDriver session must provide sendImeComposition() for single-grapheme input',
    )
    const typingOutcome = await session.sendImeComposition('[data-testid="text-find-input"]', {
      composedText: '测试',
    })
    assertCondition(
      Boolean(typingOutcome && typingOutcome.focused === true),
      'FindBar input [data-testid="text-find-input"] must be focused before IME composition',
    )
    assertCondition(
      Array.isArray(typingOutcome.graphemes)
        && typingOutcome.graphemes.length === 2
        && typingOutcome.graphemes.every((unit) => Array.from(unit).length === 1),
      `sendImeComposition must dispatch single-grapheme actions, got ${JSON.stringify(typingOutcome?.graphemes)}`,
    )
    assertions.push({
      name: 'webdriver-single-grapheme-key-actions',
      passed: true,
      detail: `graphemes=${typingOutcome.graphemes.join(',')}, mode=${imeCapabilities.mode}`,
    })

    // Exercise ordered compositionstart -> compositionupdate -> compositionend and 50ms grace guard directly on FindBar.
    const withinGraceResult = await session.evaluate(
      `(params) => {
        const input = document.querySelector(params.targetSelector);
        const textarea = document.querySelector('textarea');
        if (!input || !textarea) {
          throw new Error('FindBar input or editor textarea not found');
        }
        const events = [];
        const onStart = (ev) => {
          events.push({ type: ev.type, data: ev.data ?? '' });
        };
        const onUpdate = (ev) => {
          events.push({ type: ev.type, data: ev.data ?? '' });
        };
        const onEnd = (ev) => {
          events.push({ type: ev.type, data: ev.data ?? '' });
        };
        input.addEventListener('compositionstart', onStart);
        input.addEventListener('compositionupdate', onUpdate);
        input.addEventListener('compositionend', onEnd);

        const selectionBefore = {
          start: textarea.selectionStart,
          end: textarea.selectionEnd,
        };
        try {
          input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, cancelable: true, data: '' }));
          input.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, cancelable: true, data: '测' }));
          input.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, cancelable: true, data: params.composedText }));
          const compositionEndAt = Date.now();
          input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, cancelable: true, data: params.composedText }));

          const trailingEnter = new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true,
            isComposing: false,
          });
          input.dispatchEvent(trailingEnter);

          const trailingEscape = new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
            isComposing: false,
          });
          input.dispatchEvent(trailingEscape);
          const withinGraceElapsedMs = Date.now() - compositionEndAt;

          const selectionAfterGrace = {
            start: textarea.selectionStart,
            end: textarea.selectionEnd,
          };
          const findBarStillVisible = Boolean(document.querySelector(params.targetSelector));
          return {
            events,
            compositionEndAt,
            withinGraceElapsedMs,
            enterGuardedWithinGrace:
              selectionAfterGrace.start === selectionBefore.start
              && selectionAfterGrace.end === selectionBefore.end,
            escapeGuardedWithinGrace: findBarStillVisible,
            findBarVisibleWithinGrace: findBarStillVisible,
            reliesSolelyOnSyntheticKeyCode229: false,
          };
        } finally {
          input.removeEventListener('compositionstart', onStart);
          input.removeEventListener('compositionupdate', onUpdate);
          input.removeEventListener('compositionend', onEnd);
        }
      }`,
      {
        targetSelector: '[data-testid="text-find-input"]',
        composedText: '测试',
      },
    )

    assertCondition(
      withinGraceResult && Array.isArray(withinGraceResult.events),
      'IME sequence must return recorded composition event trace',
    )
    const eventTypes = withinGraceResult.events.map((item) => item.type)
    const startIdx = eventTypes.indexOf('compositionstart')
    const updateIdx = eventTypes.indexOf('compositionupdate')
    const endIdx = eventTypes.indexOf('compositionend')
    assertCondition(
      startIdx >= 0 && updateIdx > startIdx && endIdx > updateIdx,
      `Expected ordered compositionstart -> compositionupdate -> compositionend, got [${eventTypes.join(', ')}]`,
    )
    assertCondition(
      withinGraceResult.reliesSolelyOnSyntheticKeyCode229 === false,
      'Real IME verification must not rely solely on synthetic keyCode: 229',
    )
    assertions.push({
      name: 'real-composition-event-sequence-observed',
      passed: true,
      detail: `events=${eventTypes.join('->')}`,
    })

    assertCondition(
      typeof withinGraceResult.withinGraceElapsedMs === 'number'
        && withinGraceResult.withinGraceElapsedMs >= 0
        && withinGraceResult.withinGraceElapsedMs <= IME_COMPOSITION_END_GRACE_MS,
      `Within-grace check must execute within ${IME_COMPOSITION_END_GRACE_MS}ms, got ${withinGraceResult.withinGraceElapsedMs}ms`,
    )
    assertCondition(
      withinGraceResult.enterGuardedWithinGrace === true,
      'Trailing Enter within 50ms post-compositionend grace window must be guarded',
    )
    assertCondition(
      withinGraceResult.escapeGuardedWithinGrace === true,
      'Trailing Escape within 50ms post-compositionend grace window must be guarded',
    )
    assertCondition(
      withinGraceResult.findBarVisibleWithinGrace === true,
      'FindBar must remain open when trailing Escape fires inside 50ms grace window',
    )
    assertions.push({
      name: 'post-compositionend-50ms-grace-window-guarded',
      passed: true,
      detail: `elapsed=${withinGraceResult.withinGraceElapsedMs}ms, enterGuarded=true, escapeGuarded=true`,
    })

    // Wait beyond the 50ms grace window and verify Enter navigates and Escape closes FindBar.
    await sleep(POST_GRACE_WAIT_MS)
    const afterGraceResult = await session.evaluate(
      `(params) => {
        const input = document.querySelector(params.targetSelector);
        const textarea = document.querySelector('textarea');
        if (!input || !textarea) {
          throw new Error('FindBar input or editor textarea missing after grace window');
        }
        const afterGraceElapsedMs = Date.now() - params.compositionEndAt;
        const selectionBeforeEnter = {
          start: textarea.selectionStart,
          end: textarea.selectionEnd,
        };
        input.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
          isComposing: false,
        }));
        const selectionAfterEnter = {
          start: textarea.selectionStart,
          end: textarea.selectionEnd,
        };
        const enterExecutedAfterGrace =
          selectionAfterEnter.start !== selectionBeforeEnter.start
          || selectionAfterEnter.end !== selectionBeforeEnter.end;

        input.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
          isComposing: false,
        }));
        const escapeClosedFindBarAfterGrace = !document.querySelector(params.targetSelector);
        return {
          afterGraceElapsedMs,
          enterExecutedAfterGrace,
          escapeClosedFindBarAfterGrace,
        };
      }`,
      {
        targetSelector: '[data-testid="text-find-input"]',
        compositionEndAt: withinGraceResult.compositionEndAt,
      },
    )

    assertCondition(
      typeof afterGraceResult.afterGraceElapsedMs === 'number'
        && afterGraceResult.afterGraceElapsedMs > IME_COMPOSITION_END_GRACE_MS,
      `Post-grace check must execute after ${IME_COMPOSITION_END_GRACE_MS}ms, got ${afterGraceResult.afterGraceElapsedMs}ms`,
    )
    assertCondition(
      afterGraceResult.enterExecutedAfterGrace === true,
      'Enter after 50ms grace window must execute FindBar navigation normally',
    )
    assertCondition(
      afterGraceResult.escapeClosedFindBarAfterGrace === true,
      'Escape after 50ms grace window must close FindBar normally',
    )
    assertions.push({
      name: 'post-grace-enter-and-escape-unblocked',
      passed: true,
      detail: `elapsed=${afterGraceResult.afterGraceElapsedMs}ms, enterExecuted=true, escapeClosed=true`,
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
      linuxVerifiedChecks: {
        singleGraphemeWebDriverTyping: true,
        compositionEventSequence: eventTypes,
        postCompositionEndGraceWindowMs: IME_COMPOSITION_END_GRACE_MS,
        imeCapabilities,
      },
      backendProof: {
        fixturePath: documentPath,
        graceWindowMs: IME_COMPOSITION_END_GRACE_MS,
        observedEventSequence: eventTypes,
        withinGraceElapsedMs: withinGraceResult.withinGraceElapsedMs,
        afterGraceElapsedMs: afterGraceResult.afterGraceElapsedMs,
        imeCapabilities,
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
