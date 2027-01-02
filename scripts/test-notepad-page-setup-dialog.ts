import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { NotepadPageSetup } from '../src/lightweight-office/editors/text-editor/print'

// 1. 初始化 JSDOM 与 React 18 act 环境（须在动态导入 React / ReactDOM 之前）
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1/',
})
const { window: jsdomWindow } = dom

Object.defineProperty(globalThis, 'window', { value: jsdomWindow, configurable: true, writable: true })
Object.defineProperty(globalThis, 'document', { value: jsdomWindow.document, configurable: true, writable: true })
Object.defineProperty(globalThis, 'navigator', { value: jsdomWindow.navigator, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: jsdomWindow.HTMLElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLInputElement', { value: jsdomWindow.HTMLInputElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLSelectElement', { value: jsdomWindow.HTMLSelectElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Element', { value: jsdomWindow.Element, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Node', { value: jsdomWindow.Node, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Event', { value: jsdomWindow.Event, configurable: true, writable: true })
Object.defineProperty(globalThis, 'KeyboardEvent', { value: jsdomWindow.KeyboardEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'MouseEvent', { value: jsdomWindow.MouseEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'FocusEvent', { value: jsdomWindow.FocusEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'getComputedStyle', { value: jsdomWindow.getComputedStyle.bind(jsdomWindow), configurable: true, writable: true })
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true })

const LABELS = {
  paperSize: '纸张大小',
  orientation: '方向',
  portrait: '纵向',
  landscape: '横向',
  marginTop: '上边距 (mm)',
  marginBottom: '下边距 (mm)',
  marginLeft: '左边距 (mm)',
  marginRight: '右边距 (mm)',
  header: '页眉',
  footer: '页脚',
}

interface DomElementLike {
  value?: string
  textContent: string | null
  click(): void
  dispatchEvent(event: unknown): boolean
}

function createInitialPageSetup(): NotepadPageSetup {
  return {
    size: 'A4',
    orientation: 'portrait',
    margins: { top: 16, right: 16, bottom: 16, left: 16 },
    header: '&f',
    footer: '第 &p 页',
  }
}

async function main() {
  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const { PageSetupDialog, resolveMarginValue } = await import(
    '../src/lightweight-office/editors/text-editor/dialogs/PageSetupDialog'
  )

  const setInputValue = (input: DomElementLike, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLInputElement.prototype, 'value')?.set
    assert.ok(setter, 'HTMLInputElement value setter should exist')
    act(() => {
      setter.call(input, value)
      input.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
    })
  }

  const setSelectValue = (select: DomElementLike, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLSelectElement.prototype, 'value')?.set
    assert.ok(setter, 'HTMLSelectElement value setter should exist')
    act(() => {
      setter.call(select, value)
      select.dispatchEvent(new jsdomWindow.Event('change', { bubbles: true }))
    })
  }

  const blurInput = (input: DomElementLike) => {
    act(() => {
      input.dispatchEvent(new jsdomWindow.FocusEvent('blur', { bubbles: false }))
      input.dispatchEvent(new jsdomWindow.FocusEvent('focusout', { bubbles: true }))
    })
  }

  const mountDialog = (initialSetup: NotepadPageSetup = createInitialPageSetup()) => {
    const container = jsdomWindow.document.createElement('div')
    jsdomWindow.document.body.appendChild(container)
    const root = createRoot(container)
    const committed: NotepadPageSetup[] = []
    let closeCount = 0

    act(() => {
      root.render(
        React.createElement(PageSetupDialog, {
          title: '页面设置',
          cancelLabel: '取消',
          confirmLabel: '确定',
          labels: LABELS,
          pageSetup: initialSetup,
          onChange: (next: NotepadPageSetup) => {
            committed.push(next)
          },
          onClose: () => {
            closeCount += 1
          },
        }),
      )
    })

    const getControl = (id: string): DomElementLike => {
      const el = container.querySelector(`#${id}`) as DomElementLike | null
      assert.ok(el, `control #${id} should be rendered`)
      return el
    }

    const getButtonByText = (text: string): DomElementLike => {
      const buttons = Array.from(container.querySelectorAll('button')) as DomElementLike[]
      const btn = buttons.find((candidate) => candidate.textContent?.trim() === text)
      assert.ok(btn, `button "${text}" should be rendered`)
      return btn
    }

    return {
      container,
      committed,
      getCloseCount: () => closeCount,
      getControl,
      getButtonByText,
      unmount: () => {
        act(() => {
          root.unmount()
        })
        container.remove()
      },
    }
  }

  // 场景 1a：修改所有字段后点击「取消」，不应触发 onChange，仅调用 onClose
  {
    const h = mountDialog()
    setSelectValue(h.getControl('notepad-page-size'), 'Letter')
    setSelectValue(h.getControl('notepad-orientation'), 'landscape')
    setInputValue(h.getControl('notepad-margin-top'), '24')
    setInputValue(h.getControl('notepad-margin-bottom'), '22')
    setInputValue(h.getControl('notepad-print-header'), '新页眉')
    setInputValue(h.getControl('notepad-print-footer'), '新页脚')

    assert.equal(h.committed.length, 0, '编辑过程中不应实时触发 onChange')

    act(() => {
      h.getButtonByText('取消').click()
    })

    assert.equal(h.committed.length, 0, '点击取消后不应触发 onChange')
    assert.equal(h.getCloseCount(), 1, '点击取消应调用 onClose')
    h.unmount()
  }

  // 场景 1b：修改字段后按 Escape，不应触发 onChange，仅调用 onClose
  {
    const h = mountDialog()
    setSelectValue(h.getControl('notepad-page-size'), 'Letter')
    setInputValue(h.getControl('notepad-margin-left'), '30')

    act(() => {
      jsdomWindow.document.dispatchEvent(
        new jsdomWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })

    assert.equal(h.committed.length, 0, '按 Escape 后不应触发 onChange')
    assert.equal(h.getCloseCount(), 1, '按 Escape 应调用 onClose')
    h.unmount()
  }

  // 场景 1c：修改字段后点击遮罩背景，不应触发 onChange，仅调用 onClose
  {
    const h = mountDialog()
    setInputValue(h.getControl('notepad-print-header'), '未提交页眉')
    const backdrop = h.container.querySelector('[role="presentation"]') as DomElementLike | null
    assert.ok(backdrop, '遮罩层应存在')

    act(() => {
      backdrop.dispatchEvent(new jsdomWindow.MouseEvent('mousedown', { bubbles: true }))
    })

    assert.equal(h.committed.length, 0, '点击遮罩关闭后不应触发 onChange')
    assert.equal(h.getCloseCount(), 1, '点击遮罩关闭应调用 onClose')
    h.unmount()
  }

  // 场景 2：清空上边距并依次键入 "2"、"20" 后直接点确定（不先失焦），提交的 margins.top 精确为 20
  {
    const h = mountDialog()
    const topInput = h.getControl('notepad-margin-top')

    setInputValue(topInput, '')
    assert.equal(topInput.value, '', '清空输入框时不应立刻回弹为 5')

    setInputValue(topInput, '2')
    assert.equal(topInput.value, '2', '键入首数字 "2" 时不应立刻被夹紧为 5')

    setInputValue(topInput, '20')
    assert.equal(topInput.value, '20', '继续键入 "0" 后应为 "20" 而非 "50"')
    assert.equal(h.committed.length, 0, '未点击确定前不应触发 onChange')

    act(() => {
      h.getButtonByText('确定').click()
    })

    assert.equal(h.committed.length, 1, '点击确定应调用一次 onChange')
    assert.equal(h.committed[0]?.margins.top, 20, '未失焦直接点击确定时 margins.top 应精确为 20')
    assert.equal(h.getCloseCount(), 1, '点击确定后应关闭弹窗')
    h.unmount()
  }

  // 场景 3：越界值与空串在失焦和提交时正确夹紧或回退，且不会写入 NaN
  {
    const h = mountDialog({
      size: 'A4',
      orientation: 'portrait',
      margins: { top: 18, right: 20, bottom: 22, left: 24 },
      header: '&f',
      footer: '&p',
    })

    const topInput = h.getControl('notepad-margin-top')
    const rightInput = h.getControl('notepad-margin-right')
    const bottomInput = h.getControl('notepad-margin-bottom')
    const leftInput = h.getControl('notepad-margin-left')

    // 上边距输入下界越界值 "2" 并失焦 -> 夹紧为 "5"
    setInputValue(topInput, '2')
    blurInput(topInput)
    assert.equal(topInput.value, '5', '失焦时 "2" 应夹紧为 "5"')

    // 右边距输入上界越界值 "80" 并失焦 -> 夹紧为 "50"
    setInputValue(rightInput, '80')
    blurInput(rightInput)
    assert.equal(rightInput.value, '50', '失焦时 "80" 应夹紧为 "50"')

    // 下边距清空并失焦 -> 回退为该边当前有效值 "22"
    setInputValue(bottomInput, '')
    blurInput(bottomInput)
    assert.equal(bottomInput.value, '22', '失焦时清空值应回退至当前有效值 "22"')

    // 左边距输入负值 "-3" 不失焦直接通过表单 submit 提交 -> 夹紧为 5
    setInputValue(leftInput, '-3')
    const form = h.container.querySelector('form') as DomElementLike | null
    assert.ok(form, '对话框应包含 form 以支持回车提交')
    act(() => {
      form.dispatchEvent(new jsdomWindow.Event('submit', { bubbles: true, cancelable: true }))
    })

    assert.equal(h.committed.length, 1, '表单提交应调用一次 onChange')
    assert.deepEqual(
      h.committed[0]?.margins,
      { top: 5, right: 50, bottom: 22, left: 5 },
      '提交后的四边页边距应完成规范化夹紧与回退',
    )
    assert.equal(h.getCloseCount(), 1, '表单提交后应关闭弹窗')
    h.unmount()
  }

  // 场景 4：纯函数边界校验（小数、非法字符、空串、非有限 fallback）
  {
    assert.equal(resolveMarginValue('12.5', 16), 12.5, '合法小数应保留在 [5, 50] 内')
    assert.equal(resolveMarginValue('abc', 16), 16, '非数字字符串应回退到当前有效值而非 NaN')
    assert.equal(resolveMarginValue('-3', 16), 5, '负数应夹紧到下限 5')
    assert.equal(resolveMarginValue('', Number.NaN), 5, '空串且原值非有限时应回退至默认 5')
    assert.equal(resolveMarginValue('  ', 18), 18, '空白字符串应回退至当前有效值')
  }

  console.log('PageSetupDialog draft state and deferred margin clamp checks passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
