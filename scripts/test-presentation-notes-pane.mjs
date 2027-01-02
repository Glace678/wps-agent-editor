import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  const cleanup = () => {
    for (const [key, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }
  return { dom, cleanup }
}

async function mountHarness(initialProps) {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { PresentationNotesPane, usePresentationNotes } = await import(
    '../src/lightweight-office/editors/PresentationNotesPane.tsx'
  )

  let latestNotes = null

  function Harness(props) {
    const notes = usePresentationNotes({
      file: props.file,
      viewerReady: props.viewerReady,
      contentRevision: props.contentRevision,
      currentSlide: props.currentSlide,
      slideCount: props.slideCount,
      loading: props.loading,
      isPresenting: props.isPresenting,
      inspectSlide: props.inspectSlide,
      executeEditOperation: props.executeEditOperation,
    })
    latestNotes = notes
    return createElement(PresentationNotesPane, {
      notes,
      isPresenting: props.isPresenting,
    })
  }

  const container = document.getElementById('root')
  const root = createRoot(container)
  let currentProps = initialProps

  const render = async (nextProps = currentProps) => {
    currentProps = nextProps
    await act(async () => {
      root.render(createElement(Harness, currentProps))
    })
  }

  await render(initialProps)

  const unmount = async () => {
    await act(async () => {
      root.unmount()
    })
  }

  return {
    render,
    unmount,
    act,
    getNotes: () => latestNotes,
  }
}

async function flushMicrotasks(act) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function main() {
  const { dom, cleanup } = createDomEnv()
  try {
    const file = new PresentationFileSession('/tmp/speaker-notes-test.pptx')
    file.open()
    file.bytes = new Uint8Array([1, 2, 3]).buffer

    const slideNotesMap = new Map([
      [0, 'Slide 1 opening remarks'],
      [1, 'Slide 2 metrics breakdown'],
    ])
    const inspectedSlides = []
    const executedOps = []

    const inspectSlide = async (slideIndex) => {
      inspectedSlides.push(slideIndex)
      return {
        title: `Title ${slideIndex + 1}`,
        body: `Body ${slideIndex + 1}`,
        notes: slideNotesMap.get(slideIndex) ?? '',
      }
    }

    const executeEditOperation = async (operation) => {
      executedOps.push(operation)
      if (operation.type === 'updateNotes') {
        slideNotesMap.set(operation.slideIndex, operation.notes)
      }
      return {
        data: new Uint8Array([4, 5, 6]),
        slideCount: 2,
        currentSlideIndex: operation.slideIndex ?? 0,
        converter: 'powerpoint',
        normalizedWmfCount: 0,
      }
    }

    const baseProps = {
      file,
      viewerReady: true,
      contentRevision: 0,
      currentSlide: 0,
      slideCount: 2,
      loading: false,
      isPresenting: false,
      inspectSlide,
      executeEditOperation,
    }

    const harness = await mountHarness(baseProps)
    await flushMicrotasks(harness.act)

    // 1. Collapsed by default; expanding shows the bottom notes pane with slide 0 notes.
    assert.equal(document.querySelector('[data-testid="presentation-notes-pane"]'), null)
    assert.deepEqual(inspectedSlides, [0])

    await harness.act(async () => {
      harness.getNotes().setShowNotes(true)
    })

    const pane = document.querySelector('[data-testid="presentation-notes-pane"]')
    assert.ok(pane, 'expanding notes must render [data-testid="presentation-notes-pane"]')
    const textarea = document.querySelector('[data-testid="presentation-notes-textarea"]')
    assert.ok(textarea, 'notes pane must render textarea')
    assert.equal(textarea.value, 'Slide 1 opening remarks')
    assert.equal(harness.getNotes().hasDraft(), false)

    // 2. Editing updates draft & dirty probe; beforeSave commit flushes UpdateNotes.
    await harness.act(async () => {
      harness.getNotes().onNotesChange('Updated slide 1 notes')
    })
    assert.equal(textarea.value, 'Updated slide 1 notes')
    assert.equal(harness.getNotes().hasDraft(), true, 'uncommitted edit must report dirty draft')

    let committed = false
    await harness.act(async () => {
      committed = await harness.getNotes().commit()
    })
    assert.equal(committed, true, 'beforeSave commit must succeed')
    assert.equal(harness.getNotes().hasDraft(), false, 'dirty draft must clear after commit')
    assert.deepEqual(executedOps, [
      { type: 'updateNotes', slideIndex: 0, notes: 'Updated slide 1 notes' },
    ])

    // 3. Editing slide 0 and switching to slide 1 flushes slide 0 draft and loads slide 1 notes.
    await harness.act(async () => {
      harness.getNotes().onNotesChange('Slide 1 before switch')
    })
    assert.equal(harness.getNotes().hasDraft(), true)

    await harness.render({ ...baseProps, currentSlide: 1 })
    await flushMicrotasks(harness.act)

    assert.equal(executedOps.length, 2)
    assert.deepEqual(executedOps[1], {
      type: 'updateNotes',
      slideIndex: 0,
      notes: 'Slide 1 before switch',
    })
    assert.equal(
      document.querySelector('[data-testid="presentation-notes-textarea"]').value,
      'Slide 2 metrics breakdown',
    )

    // 4. Fullscreen presentation automatically hides the notes pane and commits any pending draft.
    await harness.act(async () => {
      harness.getNotes().onNotesChange('Slide 2 before fullscreen')
    })
    await harness.render({ ...baseProps, currentSlide: 1, isPresenting: true })
    await flushMicrotasks(harness.act)

    assert.equal(
      document.querySelector('[data-testid="presentation-notes-pane"]'),
      null,
      'fullscreen presentation must hide the notes pane',
    )
    assert.deepEqual(executedOps[2], {
      type: 'updateNotes',
      slideIndex: 1,
      notes: 'Slide 2 before fullscreen',
    })

    // Exiting fullscreen restores the pane and collapse button collapses it.
    await harness.render({ ...baseProps, currentSlide: 1, isPresenting: false })
    await flushMicrotasks(harness.act)
    const collapseBtn = document.querySelector('[data-testid="presentation-notes-collapse"]')
    assert.ok(collapseBtn, 'exiting fullscreen must restore expanded notes pane')
    await harness.act(async () => {
      collapseBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    assert.equal(
      document.querySelector('[data-testid="presentation-notes-pane"]'),
      null,
      'collapse button must hide notes pane',
    )

    // 5. Source wiring checks for no-flicker updateNotes, beforeSaveRef, dirty probe, and keyboard guard.
    const fileActionsSrc = fs.readFileSync(
      path.join(rootDir, 'src/lightweight-office/editors/use-presentation-file-actions.ts'),
      'utf8',
    )
    const viewerSrc = fs.readFileSync(
      path.join(rootDir, 'src/lightweight-office/editors/PresentationViewer.tsx'),
      'utf8',
    )
    assert.match(
      fileActionsSrc,
      /const isVisualMutation = operation\.type !== 'updateNotes'/,
      'use-presentation-file-actions must avoid contentChanged reload on updateNotes',
    )
    assert.match(
      viewerSrc,
      /notes\.commit\(\)/,
      'PresentationViewer must flush notes.commit() in beforeSaveRef',
    )
    assert.match(
      viewerSrc,
      /inline\.hasDraft\(\)\s*\|\|\s*notes\.hasDraft\(\)/,
      'PresentationViewer must include notes.hasDraft() in registerDocumentDirtyProbe',
    )
    assert.match(
      viewerSrc,
      /isEditableTarget\(event\.target\)/,
      'PresentationViewer must guard keyboard shortcuts with isEditableTarget',
    )

    // 6. IME 组合态保护：组字期间抑制标脏与 600ms 防抖提交，Esc 取消不写入，上屏或失焦兜底后再提交。
    await harness.act(async () => {
      harness.getNotes().setShowNotes(true)
    })
    const imeTextarea = document.querySelector('[data-testid="presentation-notes-textarea"]')
    assert.ok(imeTextarea, 're-expanding notes pane must render textarea')
    const baselineNotes = 'Slide 2 before fullscreen'
    assert.equal(imeTextarea.value, baselineNotes)
    assert.equal(harness.getNotes().hasDraft(), false)

    const opsCountBeforeIme = executedOps.length

    // 6a. 组合态中输入生拼音并等待超过 600ms：仅更新受控回显，不标脏、不触发 updateNotes。
    await harness.act(async () => {
      harness.getNotes().onNotesCompositionStart()
      harness.getNotes().onNotesChange(`${baselineNotes} nihao`, true)
    })
    assert.equal(imeTextarea.value, `${baselineNotes} nihao`)
    assert.equal(harness.getNotes().hasDraft(), false, 'IME composition must not mark draft dirty')

    await harness.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700))
    })
    assert.equal(
      executedOps.length,
      opsCountBeforeIme,
      'waiting >600ms during IME composition must not trigger updateNotes',
    )
    assert.equal(harness.getNotes().hasDraft(), false)

    // 6b. 按 Esc 取消组字并回到基线文本：不标脏、不触发 updateNotes。
    await harness.act(async () => {
      harness.getNotes().onNotesCompositionEnd(baselineNotes)
    })
    assert.equal(imeTextarea.value, baselineNotes)
    assert.equal(harness.getNotes().hasDraft(), false)
    await harness.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700))
    })
    assert.equal(
      executedOps.length,
      opsCountBeforeIme,
      'canceling IME composition back to baseline must not trigger updateNotes',
    )

    // 6c. 组合态结束后确认中文文本：标脏并在 600ms 防抖后正常提交一次 updateNotes。
    const confirmedChineseNotes = `${baselineNotes} 你好世界`
    await harness.act(async () => {
      harness.getNotes().onNotesCompositionStart()
      harness.getNotes().onNotesChange(`${baselineNotes} nihaoshijie`, true)
      harness.getNotes().onNotesCompositionEnd(confirmedChineseNotes)
    })
    assert.equal(imeTextarea.value, confirmedChineseNotes)
    assert.equal(harness.getNotes().hasDraft(), true, 'confirmed IME text must mark draft dirty')

    await harness.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700))
    })
    await flushMicrotasks(harness.act)
    assert.equal(executedOps.length, opsCountBeforeIme + 1)
    assert.deepEqual(executedOps[opsCountBeforeIme], {
      type: 'updateNotes',
      slideIndex: 1,
      notes: confirmedChineseNotes,
    })
    assert.equal(harness.getNotes().hasDraft(), false)

    // 6d. 组合态前已有未提交草稿时，进入 compositionstart 应取消旧定时器，避免组字期间提前提交。
    const opsCountBeforeDraftIme = executedOps.length
    await harness.act(async () => {
      harness.getNotes().onNotesChange(`${confirmedChineseNotes} a`)
      harness.getNotes().onNotesCompositionStart()
      harness.getNotes().onNotesChange(`${confirmedChineseNotes} a pinyin`, true)
    })
    await harness.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700))
    })
    assert.equal(
      executedOps.length,
      opsCountBeforeDraftIme,
      'entering composition must cancel pending debounce timer from prior non-IME edit',
    )

    // 6e. 组合态中失焦（模拟 WKWebView 未补发 compositionend）：复位组合态并提交最终文本，后续输入恢复正常。
    const blurFallbackNotes = `${confirmedChineseNotes} a 失焦确认`
    await harness.act(async () => {
      harness.getNotes().onNotesBlur(blurFallbackNotes)
    })
    await flushMicrotasks(harness.act)
    assert.equal(executedOps.length, opsCountBeforeDraftIme + 1)
    assert.deepEqual(executedOps[opsCountBeforeDraftIme], {
      type: 'updateNotes',
      slideIndex: 1,
      notes: blurFallbackNotes,
    })
    assert.equal(harness.getNotes().hasDraft(), false)

    const postBlurNotes = `${blurFallbackNotes} 后续输入`
    await harness.act(async () => {
      harness.getNotes().onNotesChange(postBlurNotes)
    })
    assert.equal(harness.getNotes().hasDraft(), true, 'normal input after blur must mark draft dirty')
    await harness.act(async () => {
      const ok = await harness.getNotes().commit()
      assert.equal(ok, true)
    })
    assert.equal(executedOps.length, opsCountBeforeDraftIme + 2)
    assert.deepEqual(executedOps[opsCountBeforeDraftIme + 1], {
      type: 'updateNotes',
      slideIndex: 1,
      notes: postBlurNotes,
    })

    await harness.unmount()
    file.close()
    console.log('presentation notes pane: ok')
  } finally {
    cleanup()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
