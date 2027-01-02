import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { findTableRegions } from '../src/lightweight-office/editors/notepad-tables'

// Initialize JSDOM before dynamically importing clipboard-paste so DOMPurify
// exercises the real browser DOMPurify.sanitize code path (including #167 parity).
const dom = new JSDOM('<!doctype html><html><body></body></html>')
const { window: jsdomWindow } = dom
Object.defineProperty(globalThis, 'window', { value: jsdomWindow, configurable: true, writable: true })
Object.defineProperty(globalThis, 'document', { value: jsdomWindow.document, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Node', { value: jsdomWindow.Node, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Element', { value: jsdomWindow.Element, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: jsdomWindow.HTMLElement, configurable: true, writable: true })

async function main() {
  const {
    convertClipboardHtmlToMarkdown,
    convertClipboardPayloadToMarkdown,
    extractPlainTextFromClipboardPayload,
    sanitizeClipboardHtml,
    serializeRangeToClipboardHtml,
    spliceMarkdownPaste,
    writeFormattedClipboardPayload,
    writeTextToClipboard,
  } = await import('../src/lightweight-office/editors/text-editor/clipboard-paste')

  let passed = 0
  function test(name: string, fn: () => void) {
    try {
      fn()
      console.log(`PASS  ${name}`)
      passed += 1
    } catch (err) {
      console.error(`FAIL  ${name}`)
      console.error(err)
      process.exitCode = 1
    }
  }

  test('converts HTML table with thead/tbody into clean notepad-md-table block', () => {
    const html = `
      <table style="border: 1px solid red" onclick="alert(1)">
        <thead><tr><th>Name</th><th>Score</th></tr></thead>
        <tbody>
          <tr><td>Alice</td><td>95</td></tr>
          <tr><td>Bob<br>Smith</td><td>88</td></tr>
        </tbody>
      </table>
    `
    const md = convertClipboardHtmlToMarkdown(html)
    assert.ok(md.includes('<table class="notepad-md-table">'), 'should add notepad-md-table class')
    assert.ok(md.includes('<thead><tr><th>Name</th><th>Score</th></tr></thead>'), 'should preserve thead/th')
    assert.ok(md.includes('<tbody><tr><td>Alice</td><td>95</td></tr><tr><td>Bob<br>Smith</td><td>88</td></tr></tbody>'), 'should preserve tbody/td and cell line breaks')
    assert.ok(!md.includes('onclick'), 'should strip event handlers')
    assert.ok(!md.includes('border: 1px'), 'should emit clean table markup')
    assert.equal(findTableRegions(md).length, 1, 'should be detected as 1 table region')
  })

  test('preserves valid colspan/rowspan and flattens nested tables inside cells', () => {
    const html = `
      <table>
        <tr><th colspan="2">Merged Header</th></tr>
        <tr><td rowspan="2">Left</td><td>Outer <table><tr><td>Inner</td></tr></table></td></tr>
        <tr><td>Bottom</td></tr>
      </table>
    `
    const md = convertClipboardHtmlToMarkdown(html)
    assert.ok(md.includes('<th colspan="2">Merged Header</th>'), 'should preserve colspan > 1')
    assert.ok(md.includes('<td rowspan="2">Left</td>'), 'should preserve rowspan > 1')
    assert.ok(md.includes('Outer') && md.includes('Inner'), 'should keep nested table text')
    assert.equal((md.match(/<table\b/gi) ?? []).length, 1, 'must not emit nested <table> tags')
  })

  test('converts rich inline marks: bold, italic, underline, strikethrough', () => {
    const html = '<p><strong>Bold</strong> and <em>Italic</em> and <u>Under</u> and <del>Strike</del> and <s>Old</s></p>'
    const md = convertClipboardHtmlToMarkdown(html)
    assert.ok(md.includes('**Bold**'), `expected bold in: ${md}`)
    assert.ok(md.includes('*Italic*'), `expected italic in: ${md}`)
    assert.ok(md.includes('<u>Under</u>'), `expected underline in: ${md}`)
    assert.ok(md.includes('~~Strike~~'), `expected del strikethrough in: ${md}`)
    assert.ok(md.includes('~~Old~~'), `expected s strikethrough in: ${md}`)
  })

  test('converts inline style spans from Word/browser clipboard HTML', () => {
    const html = '<p><span style="font-weight: 700">Heavy</span> <span style="font-style: italic">Slant</span> <span style="text-decoration: underline">Line</span> <span style="text-decoration: line-through">Cross</span></p>'
    const md = convertClipboardHtmlToMarkdown(html)
    assert.ok(md.includes('**Heavy**'), `expected styled bold in: ${md}`)
    assert.ok(md.includes('*Slant*'), `expected styled italic in: ${md}`)
    assert.ok(md.includes('<u>Line</u>'), `expected styled underline in: ${md}`)
    assert.ok(md.includes('~~Cross~~'), `expected styled strikethrough in: ${md}`)
  })

  test('converts headings and ordered/unordered lists', () => {
    const html = '<h1>Title</h1><h2>Section</h2><ul><li>First</li><li>Second</li></ul><ol><li>One</li><li>Two</li></ol>'
    const md = convertClipboardHtmlToMarkdown(html)
    assert.ok(md.includes('# Title'), `expected h1 in: ${md}`)
    assert.ok(md.includes('## Section'), `expected h2 in: ${md}`)
    assert.match(md, /^-\s+First/m, `expected bullet list in: ${md}`)
    assert.match(md, /^1\.\s+One/m, `expected ordered list in: ${md}`)
  })

  test('preserves safe links and strips unsafe link schemes while keeping visible text', () => {
    const html = [
      '<p>',
      '<a href="https://example.com/docs">Docs</a> ',
      '<a href="mailto:test@example.com">Email</a> ',
      '<a href="#section-1">Anchor</a> ',
      '<a href="javascript:alert(1)">EvilJS</a> ',
      '<a href="data:text/html,<script>alert(1)</script>">EvilData</a> ',
      '<a href="vbscript:msgbox(1)">EvilVBS</a>',
      '</p>',
    ].join('')
    const md = convertClipboardHtmlToMarkdown(html)
    assert.ok(md.includes('[Docs](https://example.com/docs)'), `expected safe https link in: ${md}`)
    assert.ok(md.includes('[Email](mailto:test@example.com)'), `expected safe mailto link in: ${md}`)
    assert.ok(md.includes('[Anchor](#section-1)'), `expected safe anchor link in: ${md}`)
    assert.ok(md.includes('EvilJS') && !md.includes('javascript:'), `must strip javascript: scheme in: ${md}`)
    assert.ok(md.includes('EvilData') && !md.includes('data:text/html'), `must strip data: scheme in: ${md}`)
    assert.ok(md.includes('EvilVBS') && !md.includes('vbscript:'), `must strip vbscript: scheme in: ${md}`)
  })

  test('strips script tags and embedded data: images', () => {
    const html = '<script>alert("xss")</script><p>Safe text<img src="data:image/png;base64,AAAA" alt="pic"></p>'
    const md = convertClipboardHtmlToMarkdown(html)
    assert.equal(md, 'Safe text')
    assert.ok(!md.includes('alert'))
    assert.ok(!md.includes('data:image'))
  })

  test('DOMPurify parity (#167): strips base/link/meta, formaction/srcdoc, and data-* while keeping span style for Turndown', () => {
    const malicious = [
      '<base href="https://evil.example/">',
      '<link rel="stylesheet" href="https://evil.example/a.css">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<div data-notepad-markdown-region="99" data-custom="x">',
      '<a href="https://example.com" formaction="https://evil.example" srcdoc="<p>bad</p>">Safe</a>',
      '<span style="font-weight: 700">BoldSpan</span>',
      '</div>',
    ].join('')
    const sanitized = sanitizeClipboardHtml(malicious)
    const root = jsdomWindow.document.createElement('div')
    root.innerHTML = sanitized
    assert.equal(root.querySelector('base'), null)
    assert.equal(root.querySelector('link'), null)
    assert.equal(root.querySelector('meta'), null)
    assert.equal(root.querySelector('[formaction]'), null)
    assert.equal(root.querySelector('[srcdoc]'), null)
    assert.equal(root.querySelector('[data-notepad-markdown-region]'), null)
    assert.equal(root.querySelector('[data-custom]'), null)
    assert.ok(root.querySelector('span')?.getAttribute('style')?.includes('font-weight'), 'span style retained for Turndown')
    const md = convertClipboardHtmlToMarkdown(malicious)
    assert.ok(md.includes('[Safe](https://example.com)'), `expected link in: ${md}`)
    assert.ok(md.includes('**BoldSpan**'), `expected styled bold span in: ${md}`)
  })

  test('falls back to normalized plain text when HTML is empty or yields no content', () => {
    assert.equal(
      convertClipboardPayloadToMarkdown({ html: '', plain: 'Line 1\r\nLine 2\rLine 3' }),
      'Line 1\nLine 2\nLine 3',
    )
    assert.equal(
      convertClipboardPayloadToMarkdown({ html: '<script>evil()</script>', plain: 'Fallback text' }),
      'Fallback text',
    )
    assert.equal(
      convertClipboardPayloadToMarkdown({ html: '<script>evil()</script>', plain: '' }),
      '',
    )
  })

  test('invokes custom sanitizer hook before conversion', () => {
    let called = false
    const md = convertClipboardHtmlToMarkdown('<p><b>Hi</b></p>', '', {
      sanitizeHtml: (raw) => {
        called = true
        return raw.replace('Hi', 'Sanitized')
      },
    })
    assert.equal(called, true)
    assert.equal(md, '**Sanitized**')
  })

  test('spliceMarkdownPaste separates table blocks and keeps untouched tables byte-identical', () => {
    const untouched = '<table class="notepad-md-table" data-keep="1"><tbody><tr><td>Keep</td></tr></tbody></table>'
    const source = `# Intro\n\n${untouched}\n\nMiddle paragraph\n\nEnd`
    const insertPos = source.indexOf('Middle paragraph') + 'Middle'.length
    const pastedTable = convertClipboardHtmlToMarkdown('<table><tr><td>New</td></tr></table>')

    const result = spliceMarkdownPaste(source, { start: insertPos, end: insertPos }, pastedTable)
    assert.equal(result.containsTable, true)
    assert.ok(result.source.includes(untouched), 'existing table must remain byte-identical')
    assert.ok(result.source.includes('<td>New</td>'), 'new table must be inserted')
    assert.ok(result.source.includes('Middle') && result.source.includes('paragraph'), 'surrounding text preserved')
    assert.equal(findTableRegions(result.source).length, 2, 'should detect both tables')
  })

  test('spliceMarkdownPaste splices inline formatted Markdown directly at range', () => {
    const source = 'Hello world!'
    const result = spliceMarkdownPaste(source, { start: 6, end: 11 }, '**Markdown**')
    assert.equal(result.containsTable, false)
    assert.equal(result.source, 'Hello **Markdown**!')
    assert.equal(result.caret, 6 + '**Markdown**'.length)
  })

  test('preserves sanitized inline marks and safe links inside HTML table cells while stripping unsafe schemes', () => {
    const html = `
      <table>
        <thead>
          <tr><th colspan="2"><strong>Header</strong> <em>Info</em></th></tr>
        </thead>
        <tbody>
          <tr>
            <td rowspan="2">
              <strong>Bold</strong>, <em>Italic</em>, <u>Under</u>, <s>Old</s>, <del>Del</del>,
              <span style="font-weight: 700; font-style: italic">Styled</span>
            </td>
            <td>
              <a href="https://example.com/guide" onclick="alert(1)">Guide</a>
              <a href="javascript:alert(1)">BadJS</a>
              <a href="data:text/html,<script>alert(1)</script>">BadData</a>
              <a href="vbscript:msgbox(1)">BadVBS</a>
            </td>
          </tr>
          <tr>
            <td>Outer <table><tr><td><strong>NestedBold</strong></td></tr></table></td>
          </tr>
        </tbody>
      </table>
    `
    const md = convertClipboardPayloadToMarkdown({ html, plain: '' })
    assert.ok(md.includes('<th colspan="2"><strong>Header</strong> <em>Info</em></th>'), `expected formatted header in: ${md}`)
    assert.ok(md.includes('<strong>Bold</strong>'), `expected strong in cell: ${md}`)
    assert.ok(md.includes('<em>Italic</em>'), `expected em in cell: ${md}`)
    assert.ok(md.includes('<u>Under</u>'), `expected u in cell: ${md}`)
    assert.ok(md.includes('<s>Old</s>'), `expected s in cell: ${md}`)
    assert.ok(md.includes('<del>Del</del>'), `expected del in cell: ${md}`)
    assert.ok(md.includes('<strong><em>Styled</em></strong>'), `expected styled span marks in cell: ${md}`)
    assert.ok(md.includes('<a href="https://example.com/guide">Guide</a>'), `expected safe link in cell: ${md}`)
    assert.ok(md.includes('BadJS') && !md.includes('javascript:'), `must strip javascript: scheme in cell: ${md}`)
    assert.ok(md.includes('BadData') && !md.includes('data:text/html'), `must strip data: scheme in cell: ${md}`)
    assert.ok(md.includes('BadVBS') && !md.includes('vbscript:'), `must strip vbscript: scheme in cell: ${md}`)
    assert.ok(!md.includes('onclick'), `must strip onclick in cell: ${md}`)
    assert.ok(md.includes('<strong>NestedBold</strong>'), `expected flattened nested table inline mark in: ${md}`)
    assert.equal((md.match(/<table\b/gi) ?? []).length, 1, 'must not emit nested <table> tags')
  })

  test('extractPlainTextFromClipboardPayload falls back to sanitized HTML text when plain is empty', () => {
    assert.equal(
      extractPlainTextFromClipboardPayload({
        html: '<p><strong>Cell</strong> text<br>Line 2<script>alert(1)</script></p>',
        plain: '',
      }),
      'Cell text\nLine 2',
    )
    assert.equal(
      extractPlainTextFromClipboardPayload({
        html: '<p>Ignored HTML</p>',
        plain: 'Preferred\r\nPlain',
      }),
      'Preferred\nPlain',
    )
    assert.equal(
      extractPlainTextFromClipboardPayload({
        html: '<script>alert(1)</script>',
        plain: '',
      }),
      '',
    )
  })

  test('plain-text bypass preserves plain text while normal paste converts HTML to Markdown', () => {
    const payload = {
      html: '<p><strong>Bold</strong></p>',
      plain: 'Bold',
    }
    assert.equal(
      convertClipboardPayloadToMarkdown(payload),
      '**Bold**',
      'normal paste should convert rich HTML to Markdown',
    )
    assert.equal(
      extractPlainTextFromClipboardPayload(payload),
      'Bold',
      'plainTextOnly bypass should strictly output plain text',
    )
    assert.equal(
      extractPlainTextFromClipboardPayload({
        html: '<p><strong>Bold</strong></p>',
        plain: '',
      }),
      'Bold',
      'plainTextOnly bypass should extract plain text when clipboard only has text/html',
    )
  })

  test('serializeRangeToClipboardHtml captures inline marks for formatted-view selection', () => {
    const container = jsdomWindow.document.createElement('div')
    container.innerHTML = '<p><strong>Hello</strong> and <em>World</em> <a href="https://example.com">Docs</a></p>'
    jsdomWindow.document.body.appendChild(container)
    try {
      const fullRange = jsdomWindow.document.createRange()
      fullRange.selectNodeContents(container.firstElementChild!)
      const fullHtml = serializeRangeToClipboardHtml(fullRange, container)
      assert.ok(fullHtml.includes('<strong>Hello</strong>'), `expected strong in range HTML: ${fullHtml}`)
      assert.ok(fullHtml.includes('<em>World</em>'), `expected em in range HTML: ${fullHtml}`)
      assert.ok(fullHtml.includes('<a href="https://example.com">Docs</a>'), `expected link in range HTML: ${fullHtml}`)

      const strongText = container.querySelector('strong')!.firstChild!
      const subRange = jsdomWindow.document.createRange()
      subRange.setStart(strongText, 0)
      subRange.setEnd(strongText, 3)
      const subHtml = serializeRangeToClipboardHtml(subRange, container)
      assert.equal(subHtml, '<strong>Hel</strong>', 'substring selection inside strong should retain strong mark')
    } finally {
      container.remove()
    }
  })

  async function testAsync(name: string, fn: () => Promise<void>) {
    try {
      await fn()
      console.log(`PASS  ${name}`)
      passed += 1
    } catch (err) {
      console.error(`FAIL  ${name}`)
      console.error(err)
      process.exitCode = 1
    }
  }

  await testAsync('writeFormattedClipboardPayload writes text/html and text/plain via ClipboardItem with writeText fallback', async () => {
    const prevClipboardItem = (globalThis as Record<string, unknown>).ClipboardItem
    class FakeClipboardItem {
      data: Record<string, Blob>
      constructor(data: Record<string, Blob>) {
        this.data = data
      }
    }
    ;(globalThis as Record<string, unknown>).ClipboardItem = FakeClipboardItem

    try {
      const writtenItems: unknown[] = []
      const fallbackTexts: string[] = []
      await writeFormattedClipboardPayload('Bold', '<strong>Bold</strong>', {
        write: async (items: unknown[]) => {
          writtenItems.push(...items)
        },
        writeText: async (text: string) => {
          fallbackTexts.push(text)
        },
      } as unknown as Pick<Clipboard, 'write' | 'writeText'>)
      assert.equal(writtenItems.length, 1, 'should write one ClipboardItem')
      assert.equal(fallbackTexts.length, 0, 'should not fall back to writeText when write succeeds')
      const item = writtenItems[0] as FakeClipboardItem
      assert.equal(await item.data['text/html'].text(), '<strong>Bold</strong>')
      assert.equal(await item.data['text/plain'].text(), 'Bold')

      // Fallback when ClipboardItem is absent
      delete (globalThis as Record<string, unknown>).ClipboardItem
      await writeFormattedClipboardPayload('PlainFallback', '<em>PlainFallback</em>', {
        write: async () => {
          throw new Error('should not call write without ClipboardItem')
        },
        writeText: async (text: string) => {
          fallbackTexts.push(text)
        },
      } as unknown as Pick<Clipboard, 'write' | 'writeText'>)
      assert.deepEqual(fallbackTexts, ['PlainFallback'])
    } finally {
      if (prevClipboardItem === undefined) {
        delete (globalThis as Record<string, unknown>).ClipboardItem
      } else {
        ;(globalThis as Record<string, unknown>).ClipboardItem = prevClipboardItem
      }
    }
  })

  await testAsync('writeTextToClipboard falls back to hidden textarea execCommand(copy) when clipboard is undefined and restores textarea focus/selection', async () => {
    const prevExecCommand = (jsdomWindow.document as unknown as Record<string, unknown>).execCommand
    const editorTextarea = jsdomWindow.document.createElement('textarea')
    editorTextarea.value = 'Hello Notepad World'
    jsdomWindow.document.body.appendChild(editorTextarea)
    editorTextarea.focus()
    editorTextarea.setSelectionRange(6, 13, 'forward')

    const execCalls: Array<{ command: string; copiedValue: string; readOnly: boolean; ariaHidden: string | null }> = []
    ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = (command: string) => {
      const active = jsdomWindow.document.activeElement as HTMLTextAreaElement | null
      execCalls.push({
        command,
        copiedValue: active ? active.value : '',
        readOnly: Boolean(active?.readOnly),
        ariaHidden: active ? active.getAttribute('aria-hidden') : null,
      })
      return true
    }

    try {
      await writeTextToClipboard('Notepad', undefined, jsdomWindow.document)
      assert.equal(execCalls.length, 1, 'should invoke execCommand once when clipboard is undefined')
      assert.equal(execCalls[0].command, 'copy')
      assert.equal(execCalls[0].copiedValue, 'Notepad')
      assert.equal(execCalls[0].readOnly, true)
      assert.equal(execCalls[0].ariaHidden, 'true')
      assert.equal(
        jsdomWindow.document.querySelectorAll('textarea').length,
        1,
        'temporary hidden textarea must be removed in finally',
      )
      assert.equal(
        jsdomWindow.document.activeElement,
        editorTextarea,
        'original textarea focus should be restored',
      )
      assert.equal(editorTextarea.selectionStart, 6, 'original selectionStart should be restored')
      assert.equal(editorTextarea.selectionEnd, 13, 'original selectionEnd should be restored')
      assert.equal(editorTextarea.selectionDirection, 'forward', 'original selectionDirection should be restored')
    } finally {
      editorTextarea.remove()
      ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = prevExecCommand
    }
  })

  await testAsync('writeFormattedClipboardPayload falls back to execCommand(copy) when clipboard is undefined and restores DOM Selection', async () => {
    const prevExecCommand = (jsdomWindow.document as unknown as Record<string, unknown>).execCommand
    const preview = jsdomWindow.document.createElement('div')
    preview.setAttribute('contenteditable', 'true')
    preview.innerHTML = '<p><strong>Bold</strong> text</p>'
    jsdomWindow.document.body.appendChild(preview)
    preview.focus()

    const strongText = preview.querySelector('strong')!.firstChild!
    const selection = jsdomWindow.getSelection()!
    const range = jsdomWindow.document.createRange()
    range.setStart(strongText, 0)
    range.setEnd(strongText, 4)
    selection.removeAllRanges()
    selection.addRange(range)

    const execCalls: Array<{ command: string; copiedValue: string }> = []
    ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = (command: string) => {
      const active = jsdomWindow.document.activeElement as HTMLTextAreaElement | null
      execCalls.push({ command, copiedValue: active ? active.value : '' })
      return true
    }

    try {
      await writeFormattedClipboardPayload('Bold', '<strong>Bold</strong>', undefined, jsdomWindow.document)
      assert.equal(execCalls.length, 1, 'should fall back to execCommand(copy) when clipboard is undefined')
      assert.equal(execCalls[0].command, 'copy')
      assert.equal(execCalls[0].copiedValue, 'Bold')
      assert.equal(
        jsdomWindow.document.querySelectorAll('textarea').length,
        0,
        'temporary hidden textarea must be removed after formatted fallback',
      )
      assert.equal(selection.rangeCount, 1, 'DOM Selection range count should be restored')
      const restored = selection.getRangeAt(0)
      assert.equal(restored.startContainer, strongText)
      assert.equal(restored.startOffset, 0)
      assert.equal(restored.endContainer, strongText)
      assert.equal(restored.endOffset, 4)
    } finally {
      selection.removeAllRanges()
      preview.remove()
      ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = prevExecCommand
    }
  })

  await testAsync('writeTextToClipboard and writeFormattedClipboardPayload recover from NotAllowedError via execCommand(copy)', async () => {
    const prevClipboardItem = (globalThis as Record<string, unknown>).ClipboardItem
    const prevExecCommand = (jsdomWindow.document as unknown as Record<string, unknown>).execCommand
    class FakeClipboardItem {
      data: Record<string, Blob>
      constructor(data: Record<string, Blob>) {
        this.data = data
      }
    }
    ;(globalThis as Record<string, unknown>).ClipboardItem = FakeClipboardItem

    const copiedTexts: string[] = []
    ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = (command: string) => {
      if (command === 'copy') {
        const active = jsdomWindow.document.activeElement as HTMLTextAreaElement | null
        copiedTexts.push(active ? active.value : '')
        return true
      }
      return false
    }

    const rejectingClipboard: Pick<Clipboard, 'write' | 'writeText'> = {
      write: async () => {
        const err = new Error('Document is not focused.')
        err.name = 'NotAllowedError'
        throw err
      },
      writeText: async () => {
        const err = new Error('Document is not focused.')
        err.name = 'NotAllowedError'
        throw err
      },
    }

    try {
      await writeTextToClipboard('PlainDenied', rejectingClipboard, jsdomWindow.document)
      await writeFormattedClipboardPayload('RichDenied', '<p>RichDenied</p>', rejectingClipboard, jsdomWindow.document)
      assert.deepEqual(copiedTexts, ['PlainDenied', 'RichDenied'])
      assert.equal(jsdomWindow.document.querySelectorAll('textarea').length, 0)
    } finally {
      ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = prevExecCommand
      if (prevClipboardItem === undefined) {
        delete (globalThis as Record<string, unknown>).ClipboardItem
      } else {
        ;(globalThis as Record<string, unknown>).ClipboardItem = prevClipboardItem
      }
    }
  })

  await testAsync('writeTextToClipboard rejects when both async clipboard and execCommand fallback fail', async () => {
    const prevExecCommand = (jsdomWindow.document as unknown as Record<string, unknown>).execCommand
    const rejectingClipboard: Pick<Clipboard, 'writeText'> = {
      writeText: async () => {
        const err = new Error('Write permission denied')
        err.name = 'NotAllowedError'
        throw err
      },
    }

    try {
      ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = () => false
      await assert.rejects(
        () => writeTextToClipboard('MustNotDeleteOnCut', rejectingClipboard, jsdomWindow.document),
        (err: unknown) => err instanceof Error && err.name === 'NotAllowedError',
        'should reject with original error when writeText rejects and execCommand returns false',
      )
      assert.equal(jsdomWindow.document.querySelectorAll('textarea').length, 0)

      ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = undefined
      await assert.rejects(
        () => writeTextToClipboard('NoExecCommand', undefined, jsdomWindow.document),
        /Clipboard write failed/,
        'should reject when clipboard is undefined and execCommand is absent',
      )
    } finally {
      ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = prevExecCommand
    }
  })

  await testAsync('writeFormattedClipboardPayload does not invoke execCommand when ClipboardItem write succeeds', async () => {
    const prevClipboardItem = (globalThis as Record<string, unknown>).ClipboardItem
    const prevExecCommand = (jsdomWindow.document as unknown as Record<string, unknown>).execCommand
    class FakeClipboardItem {
      data: Record<string, Blob>
      constructor(data: Record<string, Blob>) {
        this.data = data
      }
    }
    ;(globalThis as Record<string, unknown>).ClipboardItem = FakeClipboardItem

    let execCommandCalls = 0
    ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = () => {
      execCommandCalls += 1
      return true
    }

    const writtenItems: unknown[] = []
    try {
      await writeFormattedClipboardPayload(
        'Formatted',
        '<em>Formatted</em>',
        {
          write: async (items: unknown[]) => {
            writtenItems.push(...items)
          },
          writeText: async () => {
            throw new Error('writeText should not be called when write succeeds')
          },
        } as unknown as Pick<Clipboard, 'write' | 'writeText'>,
        jsdomWindow.document,
      )
      assert.equal(writtenItems.length, 1)
      assert.equal(execCommandCalls, 0, 'execCommand must not be invoked when clipboard.write succeeds')
    } finally {
      ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = prevExecCommand
      if (prevClipboardItem === undefined) {
        delete (globalThis as Record<string, unknown>).ClipboardItem
      } else {
        ;(globalThis as Record<string, unknown>).ClipboardItem = prevClipboardItem
      }
    }
  })

  await testAsync('performClipboardPaste lazily loads dompurify and sanitizes HTML before insertHTML', async () => {
    const { performClipboardPaste, __setDomPurifyLoaderForTests } = await import('../src/lib/clipboard-paste')
    const prevTextArea = Object.getOwnPropertyDescriptor(globalThis, 'HTMLTextAreaElement')
    const prevInput = Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement')
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const prevDataTransfer = Object.getOwnPropertyDescriptor(globalThis, 'DataTransfer')
    const prevExecCommand = (jsdomWindow.document as unknown as Record<string, unknown>).execCommand

    const editable = jsdomWindow.document.createElement('div')
    Object.defineProperty(editable, 'isContentEditable', { value: true, configurable: true })
    jsdomWindow.document.body.appendChild(editable)

    const execCalls: Array<{ command: string; value: string | undefined }> = []
    try {
      Object.defineProperty(globalThis, 'HTMLTextAreaElement', { value: jsdomWindow.HTMLTextAreaElement, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'HTMLInputElement', { value: jsdomWindow.HTMLInputElement, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'DataTransfer', { value: undefined, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          clipboard: {
            read: async () => [{
              types: ['text/html', 'text/plain'],
              getType: async (type: string) => ({
                text: async () => (
                  type === 'text/html'
                    ? '<p onclick="alert(1)" data-x="1"><strong>Safe</strong><script>evil()</script></p>'
                    : 'Safe'
                ),
              }),
            }],
          },
        },
        configurable: true,
        writable: true,
      })
      ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = (
        command: string,
        _showUi?: boolean,
        value?: string,
      ) => {
        execCalls.push({ command, value })
        return true
      }

      __setDomPurifyLoaderForTests(null)
      await performClipboardPaste('Press Ctrl+V', editable)

      assert.equal(execCalls.length, 1, 'should execute insertHTML once')
      assert.equal(execCalls[0].command, 'insertHTML')
      const inserted = execCalls[0].value ?? ''
      assert.ok(inserted.includes('<strong>Safe</strong>'), `expected sanitized strong markup, got: ${inserted}`)
      assert.ok(!inserted.includes('<script'), `must strip script tag, got: ${inserted}`)
      assert.ok(!inserted.includes('onclick'), `must strip onclick handler, got: ${inserted}`)
      assert.ok(!inserted.includes('data-x'), `must strip data-* attributes, got: ${inserted}`)
    } finally {
      __setDomPurifyLoaderForTests(null)
      editable.remove()
      jsdomWindow.document.getElementById('officeagentic-paste-hint')?.remove()
      ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = prevExecCommand
      if (prevTextArea) {
        Object.defineProperty(globalThis, 'HTMLTextAreaElement', prevTextArea)
      } else {
        delete (globalThis as Record<string, unknown>).HTMLTextAreaElement
      }
      if (prevInput) {
        Object.defineProperty(globalThis, 'HTMLInputElement', prevInput)
      } else {
        delete (globalThis as Record<string, unknown>).HTMLInputElement
      }
      if (prevNavigator) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator)
      } else {
        delete (globalThis as Record<string, unknown>).navigator
      }
      if (prevDataTransfer) {
        Object.defineProperty(globalThis, 'DataTransfer', prevDataTransfer)
      } else {
        delete (globalThis as Record<string, unknown>).DataTransfer
      }
    }
  })

  await testAsync('performClipboardPaste fails closed when dompurify import fails and retries after clearing failed cache', async () => {
    const { performClipboardPaste, __setDomPurifyLoaderForTests } = await import('../src/lib/clipboard-paste')
    const prevTextArea = Object.getOwnPropertyDescriptor(globalThis, 'HTMLTextAreaElement')
    const prevInput = Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement')
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const prevDataTransfer = Object.getOwnPropertyDescriptor(globalThis, 'DataTransfer')
    const prevExecCommand = (jsdomWindow.document as unknown as Record<string, unknown>).execCommand
    const prevConsoleError = console.error

    const editable = jsdomWindow.document.createElement('div')
    Object.defineProperty(editable, 'isContentEditable', { value: true, configurable: true })
    jsdomWindow.document.body.appendChild(editable)

    const execCalls: Array<{ command: string; value: string | undefined }> = []
    const loggedErrors: unknown[][] = []
    let currentHtml = '<p><strong>Unsafe</strong><script>alert(1)</script></p>'
    let currentText: string | null = 'Plain fallback'
    let loadAttempts = 0

    try {
      Object.defineProperty(globalThis, 'HTMLTextAreaElement', { value: jsdomWindow.HTMLTextAreaElement, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'HTMLInputElement', { value: jsdomWindow.HTMLInputElement, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'DataTransfer', { value: undefined, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          clipboard: {
            read: async () => [{
              types: currentText !== null ? ['text/html', 'text/plain'] : ['text/html'],
              getType: async (type: string) => ({
                text: async () => (type === 'text/html' ? currentHtml : (currentText ?? '')),
              }),
            }],
          },
        },
        configurable: true,
        writable: true,
      })
      ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = (
        command: string,
        _showUi?: boolean,
        value?: string,
      ) => {
        execCalls.push({ command, value })
        return true
      }
      console.error = (...args: unknown[]) => {
        loggedErrors.push(args)
      }

      __setDomPurifyLoaderForTests(async () => {
        loadAttempts += 1
        if (loadAttempts <= 2) {
          throw new Error(`simulated dompurify load failure #${loadAttempts}`)
        }
        return await import('dompurify')
      })

      // 1. HTML + plain text when loader fails -> fail closed (no insertHTML), fall back to insertText.
      await performClipboardPaste('Press Ctrl+V', editable)
      assert.equal(loadAttempts, 1, 'should attempt to load dompurify once')
      assert.equal(execCalls.some((c) => c.command === 'insertHTML'), false, 'must never insert unsanitized HTML')
      assert.deepEqual(execCalls, [{ command: 'insertText', value: 'Plain fallback' }])
      assert.equal(loggedErrors.length, 1, 'should log dompurify load failure')

      // 2. HTML only when loader fails -> fail closed (no insertHTML) and show paste hint.
      execCalls.length = 0
      currentText = null
      await performClipboardPaste('Press Ctrl+V', editable)
      assert.equal(loadAttempts, 2, 'failed promise cache must be cleared so second call retries')
      assert.equal(execCalls.length, 0, 'must not insert unsanitized HTML or empty text')
      assert.equal(
        jsdomWindow.document.getElementById('officeagentic-paste-hint')?.textContent,
        'Press Ctrl+V',
        'should show paste hint when HTML cannot be sanitized and no plain text exists',
      )

      // 3. Subsequent retry succeeds once dompurify chunk becomes available.
      currentHtml = '<b>Recovered</b><script>bad()</script>'
      await performClipboardPaste('Press Ctrl+V', editable)
      assert.equal(loadAttempts, 3, 'third call should retry and succeed')
      assert.equal(execCalls.length, 1)
      assert.equal(execCalls[0].command, 'insertHTML')
      assert.equal(execCalls[0].value, '<b>Recovered</b>')
    } finally {
      console.error = prevConsoleError
      __setDomPurifyLoaderForTests(null)
      editable.remove()
      jsdomWindow.document.getElementById('officeagentic-paste-hint')?.remove()
      ;(jsdomWindow.document as unknown as Record<string, unknown>).execCommand = prevExecCommand
      if (prevTextArea) {
        Object.defineProperty(globalThis, 'HTMLTextAreaElement', prevTextArea)
      } else {
        delete (globalThis as Record<string, unknown>).HTMLTextAreaElement
      }
      if (prevInput) {
        Object.defineProperty(globalThis, 'HTMLInputElement', prevInput)
      } else {
        delete (globalThis as Record<string, unknown>).HTMLInputElement
      }
      if (prevNavigator) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator)
      } else {
        delete (globalThis as Record<string, unknown>).navigator
      }
      if (prevDataTransfer) {
        Object.defineProperty(globalThis, 'DataTransfer', prevDataTransfer)
      } else {
        delete (globalThis as Record<string, unknown>).DataTransfer
      }
    }
  })

  if (process.exitCode) {
    process.exit(1)
  }
  console.log(`\nPASSED ${passed} clipboard paste unit tests.`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
