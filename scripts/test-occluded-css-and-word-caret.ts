/**
 * Regression suite for window-occluded / window-hidden CSS animation pause rules
 * and WordCaret native occlusion lifecycle wiring:
 * 1. src/index.css pauses .animate-spin, .animate-pulse, and .officeagentic-word-caret
 *    under both :root[data-window-occluded="true"] and :root[data-window-hidden="true"].
 * 2. src/lightweight-office/word-editor.css keeps .officeagentic-word-caret static
 *    and visible (animation: none; opacity: 1;) under prefers-reduced-motion: reduce.
 * 3. src/lightweight-office/components/WordCaret.tsx uses isWindowEffectivelyHidden()
 *    and subscribeWindowOccluded() to hide the caret immediately when occluded,
 *    restore via scheduleUpdate() when visible, and unsubscribe on cleanup.
 * 4. Runtime verification of window-events occlusion state transitions and unsubscribe.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  handleWindowOccludedEvent,
  isWindowEffectivelyHidden,
  resetWindowEventStateForTest,
  subscribeWindowOccluded,
} from '../src/lib/window-events'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readSource = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

function testGlobalOccludedCssSelectors() {
  const indexCss = readSource('src/index.css')

  const pauseRuleMatch = /((?::root\[data-window-(?:occluded|hidden)="true"\][^{]*,\s*)*:root\[data-window-(?:occluded|hidden)="true"\][^{]*)\{\s*animation-play-state:\s*paused;\s*\}/m.exec(
    indexCss,
  )
  assert.ok(
    pauseRuleMatch,
    'src/index.css must define a :root[data-window-occluded/hidden="true"] animation-play-state: paused rule',
  )

  const selectorList = pauseRuleMatch[1]
  for (const className of ['.animate-spin', '.animate-pulse', '.officeagentic-word-caret']) {
    assert.ok(
      selectorList.includes(`:root[data-window-occluded="true"] ${className}`),
      `src/index.css must pause ${className} under :root[data-window-occluded="true"]`,
    )
    assert.ok(
      selectorList.includes(`:root[data-window-hidden="true"] ${className}`),
      `src/index.css must pause ${className} under :root[data-window-hidden="true"]`,
    )
  }
}

function testWordEditorReducedMotionContract() {
  const wordEditorCss = readSource('src/lightweight-office/word-editor.css')

  const reducedMotionMatch = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.officeagentic-word-caret\s*\{([\s\S]*?)\}/m.exec(
    wordEditorCss,
  )
  assert.ok(
    reducedMotionMatch,
    'word-editor.css must style .officeagentic-word-caret under @media (prefers-reduced-motion: reduce)',
  )
  assert.match(
    reducedMotionMatch[1],
    /animation:\s*none;/,
    'word-editor.css must disable caret blink animation under prefers-reduced-motion: reduce',
  )
  assert.match(
    reducedMotionMatch[1],
    /opacity:\s*1;/,
    'word-editor.css must keep caret visibly solid (opacity: 1) under prefers-reduced-motion: reduce',
  )
}

function testWordCaretOcclusionWiring() {
  const wordCaretTsx = readSource('src/lightweight-office/components/WordCaret.tsx')

  assert.match(
    wordCaretTsx,
    /import\s*\{[^}]*\bisWindowEffectivelyHidden\b[^}]*\bsubscribeWindowOccluded\b[^}]*\}\s*from\s*['"]@\/lib\/window-events['"]/,
    'WordCaret.tsx must import isWindowEffectivelyHidden and subscribeWindowOccluded from @/lib/window-events',
  )

  assert.match(
    wordCaretTsx,
    /const\s+isEditorFocused\s*=\s*useCallback\([^)]*\)\s*(?::\s*boolean)?\s*=>\s*\{\s*if\s*\(isWindowEffectivelyHidden\(\)\)\s*return\s+false/,
    'WordCaret.tsx isEditorFocused must guard on isWindowEffectivelyHidden()',
  )

  assert.doesNotMatch(
    wordCaretTsx,
    /document\.visibilityState\s*===\s*['"]hidden['"]/,
    'WordCaret.tsx should rely on isWindowEffectivelyHidden() instead of checking only document.visibilityState === "hidden"',
  )

  assert.match(
    wordCaretTsx,
    /const\s+unsubscribeOccluded\s*=\s*subscribeWindowOccluded\(\(\s*occluded\s*\)\s*=>\s*\{[\s\S]*?hideCaretImmediately\(\)[\s\S]*?scheduleUpdate\(\)[\s\S]*?\}\)/,
    'WordCaret.tsx must subscribe to subscribeWindowOccluded to hideCaretImmediately() on occlusion and scheduleUpdate() on restore',
  )

  assert.match(
    wordCaretTsx,
    /return\s*\(\)\s*=>\s*\{[\s\S]*?unsubscribeOccluded\(\)/,
    'WordCaret.tsx must call unsubscribeOccluded() in its effect cleanup',
  )
}

function testOcclusionEventRuntimeFlow() {
  resetWindowEventStateForTest()
  const events: string[] = []
  const unsubscribe = subscribeWindowOccluded((occluded) => {
    if (occluded || isWindowEffectivelyHidden()) {
      events.push('hide')
    } else {
      events.push('restore')
    }
  })

  try {
    assert.equal(isWindowEffectivelyHidden(), false)

    assert.equal(handleWindowOccludedEvent({ occluded: true }), true)
    assert.equal(isWindowEffectivelyHidden(), true)
    assert.deepEqual(events, ['hide'])

    assert.equal(handleWindowOccludedEvent({ occluded: false }), true)
    assert.equal(isWindowEffectivelyHidden(), false)
    assert.deepEqual(events, ['hide', 'restore'])

    unsubscribe()
    assert.equal(handleWindowOccludedEvent({ occluded: true }), true)
    assert.deepEqual(events, ['hide', 'restore'], 'unsubscribed listener must not fire after cleanup')
  } finally {
    unsubscribe()
    resetWindowEventStateForTest()
  }
}

testGlobalOccludedCssSelectors()
testWordEditorReducedMotionContract()
testWordCaretOcclusionWiring()
testOcclusionEventRuntimeFlow()
console.log('PASS occluded CSS & WordCaret occlusion structural checks passed')
