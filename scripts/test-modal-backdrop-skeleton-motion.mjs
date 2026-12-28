// Structural regression test for modal backdrop blur removal and loading
// skeleton pulse governance:
// 1. Target modal overlays (SaveConfirmDialog, NotepadModal, ShortcutSettingsModal)
//    and LightweightDocumentEditor do not use full-viewport backdrop-blur.
// 2. Target modal overlays use slightly darker translucent scrims while
//    preserving aria-modal, role="dialog", and useModalDialog focus management.
// 3. ShortcutSettingsModal Suspense fallback includes motion-reduce:animate-none.
// 4. DocumentLoadingSkeleton collapses per-item animate-pulse nodes to container
//    level, attaches motion-reduce:animate-none, and pauses pulse animations when
//    the window is occluded or hidden via window-events + visibilitychange.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readSource = (relPath) => fs.readFileSync(path.join(repoRoot, relPath), 'utf8')

const TARGET_FILES = [
  'src/lightweight-office/components/SaveConfirmDialog.tsx',
  'src/lightweight-office/components/NotepadModal.tsx',
  'src/lightweight-office/document-shortcuts.tsx',
  'src/lightweight-office/LightweightDocumentEditor.tsx',
]

// 1. None of the four target files may contain backdrop-blur.
for (const relPath of TARGET_FILES) {
  const src = readSource(relPath)
  assert.doesNotMatch(
    src,
    /\bbackdrop-blur(?:-\[[^\]]+\]|-[a-z0-9]+)?\b/,
    `${relPath} must not use backdrop-blur on modal overlays`,
  )
}

// 2. SaveConfirmDialog backdrop scrim and accessibility contract.
{
  const src = readSource('src/lightweight-office/components/SaveConfirmDialog.tsx')
  assert.match(
    src,
    /fixed inset-0 z-\[9999\] flex items-center justify-center bg-black\/55 p-4 select-none/,
    'SaveConfirmDialog backdrop must use bg-black/55 without backdrop-blur',
  )
  assert.match(src, /useModalDialog<HTMLElement>/, 'SaveConfirmDialog must keep useModalDialog')
  assert.match(src, /role="dialog"/, 'SaveConfirmDialog must keep role="dialog"')
  assert.match(src, /aria-modal="true"/, 'SaveConfirmDialog must keep aria-modal="true"')
}

// 3. NotepadModal backdrop scrim and accessibility contract.
{
  const src = readSource('src/lightweight-office/components/NotepadModal.tsx')
  assert.match(
    src,
    /absolute inset-0 z-50 flex items-center justify-center bg-black\/45 p-4/,
    'NotepadModal backdrop must use bg-black/45 without backdrop-blur',
  )
  assert.match(src, /useModalDialog<HTMLElement>/, 'NotepadModal must keep useModalDialog')
  assert.match(src, /role="dialog"/, 'NotepadModal must keep role="dialog"')
  assert.match(src, /aria-modal="true"/, 'NotepadModal must keep aria-modal="true"')
}

// 4. ShortcutSettingsModal backdrop scrim and Suspense fallback motion-reduce guard.
{
  const src = readSource('src/lightweight-office/document-shortcuts.tsx')
  assert.match(
    src,
    /absolute inset-0 z-50 flex items-center justify-center bg-black\/45 p-4/,
    'ShortcutSettingsModal backdrop must use bg-black/45 without backdrop-blur',
  )
  assert.match(src, /useModalDialog<HTMLElement>/, 'ShortcutSettingsModal must keep useModalDialog')
  assert.match(src, /role="dialog"/, 'ShortcutSettingsModal must keep role="dialog"')
  assert.match(src, /aria-modal="true"/, 'ShortcutSettingsModal must keep aria-modal="true"')
  assert.match(
    src,
    /<Suspense fallback=\{<div className="[^"]*\banimate-pulse\b[^"]*\bmotion-reduce:animate-none\b[^"]*" \/>\}>/,
    'ShortcutSettingsModal Suspense fallback must pair animate-pulse with motion-reduce:animate-none',
  )
}

// 5. DocumentLoadingSkeleton pulse convergence, motion-reduce, and window occlusion pause.
{
  const src = readSource('src/lightweight-office/LightweightDocumentEditor.tsx')
  assert.match(
    src,
    /import\s*\{[^}]*\bisWindowEffectivelyHidden\b[^}]*\bsubscribeWindowOccluded\b[^}]*\}\s*from\s*['"]@\/lib\/window-events['"]/,
    'LightweightDocumentEditor must import isWindowEffectivelyHidden and subscribeWindowOccluded from @/lib/window-events',
  )

  const skeletonBodyStart = src.indexOf('function renderDocumentSkeletonBody(')
  const skeletonStart = src.indexOf('function DocumentLoadingSkeleton(')
  assert.ok(skeletonStart !== -1, 'DocumentLoadingSkeleton must exist in LightweightDocumentEditor.tsx')
  const sliceStart =
    skeletonBodyStart !== -1 && skeletonBodyStart < skeletonStart ? skeletonBodyStart : skeletonStart
  const nextFnStart = src.indexOf('function EditorPanel(', skeletonStart)
  assert.ok(nextFnStart > skeletonStart, 'EditorPanel must follow DocumentLoadingSkeleton')
  const skeletonSrc = src.slice(sliceStart, nextFnStart)

  // Must subscribe to both native window occlusion and document visibilitychange,
  // and clean up both listeners on unmount.
  assert.match(
    skeletonSrc,
    /useState<boolean>\(\(\)\s*=>\s*isWindowEffectivelyHidden\(\)\)/,
    'DocumentLoadingSkeleton must initialize hidden state from isWindowEffectivelyHidden()',
  )
  assert.match(
    skeletonSrc,
    /subscribeWindowOccluded\(/,
    'DocumentLoadingSkeleton must subscribe via subscribeWindowOccluded',
  )
  assert.match(
    skeletonSrc,
    /addEventListener\(\s*['"]visibilitychange['"]/,
    'DocumentLoadingSkeleton must listen to document visibilitychange',
  )
  assert.match(
    skeletonSrc,
    /removeEventListener\(\s*['"]visibilitychange['"]/,
    'DocumentLoadingSkeleton must remove visibilitychange listener on cleanup',
  )

  // Per-cell animate-pulse classes must be collapsed into a single shared pulseClass definition.
  const pulseMatches = skeletonSrc.match(/\banimate-pulse\b/g) ?? []
  assert.equal(
    pulseMatches.length,
    1,
    `DocumentLoadingSkeleton should define animate-pulse once in container pulseClass (found ${pulseMatches.length})`,
  )
  assert.match(
    skeletonSrc,
    /const\s+pulseClass\s*=\s*windowHidden\s*\?\s*''\s*:\s*['"]\s*animate-pulse motion-reduce:animate-none['"]/,
    'DocumentLoadingSkeleton pulseClass must gate animate-pulse on windowHidden and include motion-reduce:animate-none',
  )

  // Verify no animate-pulse remains inside Array.from / .map loops in DocumentLoadingSkeleton.
  const arrayLoopBodies = skeletonSrc.match(/Array\.from\([\s\S]*?\)\)/g) ?? []
  assert.ok(arrayLoopBodies.length >= 3, 'Expected excel/code Array.from skeleton loops to exist')
  for (const loopBody of arrayLoopBodies) {
    assert.doesNotMatch(
      loopBody,
      /\banimate-pulse\b/,
      'Per-cell skeleton loops must not attach animate-pulse to individual cells',
    )
  }
}

// 6. Every animate-pulse occurrence across all four target files must be paired with motion-reduce:animate-none.
for (const relPath of TARGET_FILES) {
  const src = readSource(relPath)
  const lines = src.split('\n')
  lines.forEach((line, idx) => {
    if (/\banimate-pulse\b/.test(line)) {
      assert.match(
        line,
        /\bmotion-reduce:animate-none\b/,
        `${relPath}:${idx + 1} uses animate-pulse without motion-reduce:animate-none`,
      )
    }
  })
}

console.log('All modal backdrop blur and skeleton motion regression checks passed.')
