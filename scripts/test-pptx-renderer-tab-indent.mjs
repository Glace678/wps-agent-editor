import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(root, 'node_modules', '@aiden0z', 'pptx-renderer', 'dist')
const require = createRequire(import.meta.url)

// ---------------------------------------------------------------------------
// Minimal XML + HTML DOM shim sufficient for buildPresentation() + renderSlide()
// ---------------------------------------------------------------------------
class MiniAttr {
  constructor(name, value, namespaceURI = null) {
    this.name = name
    const colon = name.indexOf(':')
    this.localName = colon >= 0 ? name.slice(colon + 1) : name
    this.value = value
    this.namespaceURI = namespaceURI
  }
}

class MiniXmlElement {
  constructor(tagName, attrs = {}, parent = null) {
    this.tagName = tagName
    const colon = tagName.indexOf(':')
    this.localName = colon >= 0 ? tagName.slice(colon + 1) : tagName
    this.parentNode = parent
    this.children = []
    this.childNodes = []
    this._attrMap = new Map()
    this._nsMap = new Map()
    this.attributes = []
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'xmlns') {
        this._nsMap.set('', v)
      } else if (k.startsWith('xmlns:')) {
        this._nsMap.set(k.slice(6), v)
      }
    }
    for (const [k, v] of Object.entries(attrs)) {
      this._attrMap.set(k, v)
      const c = k.indexOf(':')
      const prefix = c >= 0 ? k.slice(0, c) : null
      const ns = prefix && prefix !== 'xmlns' ? this.lookupNamespaceURI(prefix) : null
      this.attributes.push(new MiniAttr(k, v, ns))
    }
  }

  lookupNamespaceURI(prefix) {
    if (this._nsMap.has(prefix)) return this._nsMap.get(prefix)
    return this.parentNode ? this.parentNode.lookupNamespaceURI(prefix) : null
  }

  hasAttribute(name) {
    return this._attrMap.has(name)
  }

  getAttribute(name) {
    return this._attrMap.has(name) ? this._attrMap.get(name) : null
  }

  get textContent() {
    let out = ''
    for (const node of this.childNodes) {
      out += typeof node === 'string' ? node : node.textContent
    }
    return out
  }
}

function decodeEntities(str) {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
}

function parseMiniXml(xml) {
  const cleaned = xml.replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '')
  const tokenRe = /<(\/?)([^\s/>]+)([^>]*?)(\/?)>|([^<]+)/g
  let rootEl = null
  const stack = []
  let match
  while ((match = tokenRe.exec(cleaned)) !== null) {
    const [, closing, tagName, rawAttrs, selfClosing, text] = match
    if (text !== undefined) {
      if (stack.length > 0) {
        stack[stack.length - 1].childNodes.push(decodeEntities(text))
      }
      continue
    }
    if (closing) {
      stack.pop()
      continue
    }
    const attrs = {}
    const attrRe = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
    let am
    while ((am = attrRe.exec(rawAttrs)) !== null) {
      attrs[am[1]] = decodeEntities(am[2] ?? am[3] ?? '')
    }
    const parent = stack.length > 0 ? stack[stack.length - 1] : null
    const el = new MiniXmlElement(tagName, attrs, parent)
    if (!rootEl) rootEl = el
    if (parent) {
      parent.children.push(el)
      parent.childNodes.push(el)
    }
    if (!selfClosing) {
      stack.push(el)
    }
  }
  return {
    documentElement: rootEl,
    querySelector() {
      return null
    },
  }
}

class MiniHtmlTextNode {
  constructor(text) {
    this.nodeType = 3
    this.textContent = String(text)
    this.parentNode = null
  }
}

class MiniHtmlElement {
  constructor(tagName) {
    this.nodeType = 1
    this.tagName = tagName.toUpperCase()
    this.style = {}
    this.attributes = new Map()
    this.childNodes = []
    this.children = []
    this.parentNode = null
    this.isConnected = false
    this._textContent = ''
  }

  get firstChild() {
    return this.childNodes[0] ?? null
  }

  get textContent() {
    if (this.childNodes.length === 0) return this._textContent
    return this.childNodes.map((n) => n.textContent ?? '').join('')
  }

  set textContent(val) {
    this.childNodes = []
    this.children = []
    this._textContent = val == null ? '' : String(val)
  }

  setAttribute(k, v) {
    this.attributes.set(k, String(v))
  }

  setAttributeNS(_ns, k, v) {
    this.attributes.set(k, String(v))
  }

  getAttribute(k) {
    return this.attributes.get(k) ?? null
  }

  removeAttribute(k) {
    this.attributes.delete(k)
  }

  appendChild(child) {
    child.parentNode = this
    this.childNodes.push(child)
    if (child.nodeType === 1) this.children.push(child)
    return child
  }

  insertBefore(child, ref) {
    child.parentNode = this
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) return this.appendChild(child)
    this.childNodes.splice(idx, 0, child)
    if (child.nodeType === 1) {
      const cIdx = this.children.indexOf(ref)
      if (cIdx < 0) this.children.push(child)
      else this.children.splice(cIdx, 0, child)
    }
    return child
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    const cIdx = this.children.indexOf(child)
    if (cIdx >= 0) this.children.splice(cIdx, 1)
    child.parentNode = null
    return child
  }

  addEventListener() {}
}

function installDomGlobals() {
  globalThis.DOMParser = class {
    parseFromString(xml) {
      return parseMiniXml(xml)
    }
  }
  const body = new MiniHtmlElement('body')
  body.isConnected = true
  globalThis.document = {
    body,
    createElement(tag) {
      return new MiniHtmlElement(tag)
    },
    createElementNS(_ns, tag) {
      return new MiniHtmlElement(tag)
    },
    createTextNode(text) {
      return new MiniHtmlTextNode(text)
    },
  }
}

installDomGlobals()

// ---------------------------------------------------------------------------
// Synthetic PPTX XML builder
// ---------------------------------------------------------------------------
function buildSyntheticFiles({
  presDefaultTextStyleXml = '',
  masterBodyStyleXml = '',
  masterDefaultTextStyleXml = '',
  shapeLstStyleXml = '',
  paragraphPPrAttrs = '',
  paragraphPPrChildrenXml = '',
  runsXml = '<a:r><a:rPr sz="1200"/><a:t>A&#x9;B&#x9;C</a:t></a:r>',
  phType = 'body',
  themeXml = '',
}) {
  const presentationXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000"/>
  ${presDefaultTextStyleXml}
</p:presentation>`

  const presentationRelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`

  const masterXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree/></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:txStyles>
    ${masterBodyStyleXml}
  </p:txStyles>
  ${masterDefaultTextStyleXml}
</p:sldMaster>`

  const layoutXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree/></p:cSld>
</p:sldLayout>`

  const layoutRelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`

  const slideXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr>
          <p:cNvPr id="2" name="TextBox 1"/>
          <p:cNvSpPr/>
          <p:nvPr>${phType ? `<p:ph type="${phType}"/>` : ''}</p:nvPr>
        </p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="6000000" cy="2000000"/></a:xfrm>
        </p:spPr>
        <p:txBody>
          <a:bodyPr/>
          ${shapeLstStyleXml}
          <a:p>
            <a:pPr ${paragraphPPrAttrs}>${paragraphPPrChildrenXml}</a:pPr>
            ${runsXml}
          </a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`

  const slideRelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`

  const masterRelsXml = themeXml
    ? `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`
    : ''

  return {
    contentTypes: '',
    presentation: presentationXml,
    presentationRels: presentationRelsXml,
    slides: new Map([['ppt/slides/slide1.xml', slideXml]]),
    slideRels: new Map([['ppt/slides/_rels/slide1.xml.rels', slideRelsXml]]),
    slideLayouts: new Map([['ppt/slideLayouts/slideLayout1.xml', layoutXml]]),
    slideLayoutRels: new Map([['ppt/slideLayouts/_rels/slideLayout1.xml.rels', layoutRelsXml]]),
    slideMasters: new Map([['ppt/slideMasters/slideMaster1.xml', masterXml]]),
    slideMasterRels: masterRelsXml
      ? new Map([['ppt/slideMasters/_rels/slideMaster1.xml.rels', masterRelsXml]])
      : new Map(),
    themes: themeXml ? new Map([['ppt/theme/theme1.xml', themeXml]]) : new Map(),
    themeOverrides: new Map(),
    media: new Map(),
    charts: new Map(),
    chartRels: new Map(),
    chartStyles: new Map(),
    chartColors: new Map(),
    diagramDrawings: new Map(),
  }
}

function findParagraphDivs(rootEl) {
  const found = []
  function walk(node) {
    if (!node || node.nodeType !== 1) return
    if (node.tagName === 'DIV' && node.style && node.style.tabSize !== undefined) {
      found.push(node)
    }
    for (const child of node.children || []) walk(child)
  }
  walk(rootEl)
  return found
}

function findInlineBlockSpacers(el) {
  const spacers = []
  function walk(node) {
    if (!node || node.nodeType !== 1) return
    if (node.tagName === 'SPAN' && node.style && node.style.display === 'inline-block') {
      spacers.push(node)
    }
    for (const child of node.children || []) walk(child)
  }
  walk(el)
  return spacers
}

function renderSingleParagraph(mod, spec) {
  const files = buildSyntheticFiles(spec)
  const pres = mod.buildPresentation(files)
  const { element: slideEl } = mod.renderSlide(pres, pres.slides[0])
  const paragraphs = findParagraphDivs(slideEl)
  assert.equal(paragraphs.length, 1, 'Expected exactly one paragraph div with tabSize')
  return paragraphs[0]
}

// ---------------------------------------------------------------------------
// Load all three renderer bundles (Node ESM, Browser ESM, CJS)
// ---------------------------------------------------------------------------
const nodeEsm = await import(pathToFileURL(path.join(distDir, 'aiden0z-pptx-renderer.es.js')).href)
const browserEsm = await import(pathToFileURL(path.join(distDir, 'aiden0z-pptx-renderer.browser.es.js')).href)
const cjs = require(path.join(distDir, 'aiden0z-pptx-renderer.cjs'))

const bundles = [
  ['node-esm', nodeEsm],
  ['browser-esm', browserEsm],
  ['cjs', cjs],
]

for (const [label, mod] of bundles) {
  // Case 1: Empty upper lvl1pPr must NOT block inheritance from master bodyStyle defTabSz="685800" (72px)
  {
    const p = renderSingleParagraph(mod, {
      shapeLstStyleXml: '<a:lstStyle><a:lvl1pPr/></a:lstStyle>',
      masterBodyStyleXml: '<p:bodyStyle><a:lvl1pPr defTabSz="685800"/></p:bodyStyle>',
    })
    assert.equal(
      p.style.tabSize,
      '72px',
      `${label}: empty upper lvl1pPr must inherit master defTabSz=685800 (72px)`,
    )
  }

  // Case 2: presentation.defaultTextStyle defTabSz="685800" (72px) must be used as lowest-priority fallback
  {
    const p = renderSingleParagraph(mod, {
      presDefaultTextStyleXml: '<p:defaultTextStyle><a:lvl1pPr defTabSz="685800"/></p:defaultTextStyle>',
      shapeLstStyleXml: '<a:lstStyle><a:lvl1pPr/></a:lstStyle>',
    })
    assert.equal(
      p.style.tabSize,
      '72px',
      `${label}: presentation.defaultTextStyle defTabSz=685800 must resolve to 72px`,
    )
  }

  // Case 3: Explicit 1-inch defTabSz="914400" (96px) must NOT be discarded
  {
    const p = renderSingleParagraph(mod, {
      masterBodyStyleXml: '<p:bodyStyle><a:lvl1pPr defTabSz="914400"/></p:bodyStyle>',
    })
    assert.equal(
      p.style.tabSize,
      '96px',
      `${label}: explicit defTabSz=914400 (1 inch) must resolve to 96px`,
    )
  }

  // Case 4: defTabSz="457200" (48px) with marginLeft=64px (marL="609600") must keep tabSize="48px" (NOT "1px")
  {
    const p = renderSingleParagraph(mod, {
      paragraphPPrAttrs: 'defTabSz="457200" marL="609600"',
      paragraphPPrChildrenXml: '<a:buNone/>',
      runsXml: '<a:r><a:rPr sz="1200"/><a:t>A&#x9;B&#x9;C</a:t></a:r>',
    })
    assert.equal(
      p.style.tabSize,
      '48px',
      `${label}: marginLeft >= tabSizePx must not truncate paragraph tabSize to 1px`,
    )
  }

  // Case 5a: Non-hanging indent (marL=48px, indent=0) with leading \t must NOT insert inline-block spacer
  {
    const p = renderSingleParagraph(mod, {
      paragraphPPrAttrs: 'marL="457200" indent="0"',
      paragraphPPrChildrenXml: '<a:buNone/>',
      runsXml: '<a:r><a:rPr sz="1200"/><a:t>&#x9;Hello</a:t></a:r>',
    })
    const spacers = findInlineBlockSpacers(p)
    assert.equal(
      spacers.length,
      0,
      `${label}: non-hanging indent (textIndent=0) must not insert inline-block spacer`,
    )
    assert.equal(
      p.textContent,
      '\tHello',
      `${label}: non-hanging indent leading tab text must remain intact`,
    )
  }

  // Case 5b: Positive first-line indent (marL=48px, indent=+24px) with leading \t must NOT insert spacer
  {
    const p = renderSingleParagraph(mod, {
      paragraphPPrAttrs: 'marL="457200" indent="228600"',
      paragraphPPrChildrenXml: '<a:buNone/>',
      runsXml: '<a:r><a:rPr sz="1200"/><a:t>&#x9;Hello</a:t></a:r>',
    })
    const spacers = findInlineBlockSpacers(p)
    assert.equal(
      spacers.length,
      0,
      `${label}: positive first-line indent must not insert inline-block spacer`,
    )
  }

  // Case 5c: Standard hanging indent (marL=48px, indent=-48px) with leading \t MUST insert 48px spacer
  {
    const p = renderSingleParagraph(mod, {
      paragraphPPrAttrs: 'marL="457200" indent="-457200"',
      paragraphPPrChildrenXml: '<a:buNone/>',
      runsXml: '<a:r><a:rPr sz="1200"/><a:t>&#x9;Hello</a:t></a:r>',
    })
    const spacers = findInlineBlockSpacers(p)
    assert.equal(spacers.length, 1, `${label}: standard hanging indent must insert one spacer`)
    assert.equal(spacers[0].style.width, '48px', `${label}: standard hanging indent spacer width must be 48px`)
    assert.equal(p.textContent, 'Hello', `${label}: leading tab must be consumed by hanging indent spacer`)
  }

  // Case 5d: Partial hanging indent (marL=48px, indent=-24px) MUST insert 24px spacer = min(48, 24)
  {
    const p = renderSingleParagraph(mod, {
      paragraphPPrAttrs: 'marL="457200" indent="-228600"',
      paragraphPPrChildrenXml: '<a:buNone/>',
      runsXml: '<a:r><a:rPr sz="1200"/><a:t>&#x9;Hello</a:t></a:r>',
    })
    const spacers = findInlineBlockSpacers(p)
    assert.equal(spacers.length, 1, `${label}: partial hanging indent must insert one spacer`)
    assert.equal(spacers[0].style.width, '24px', `${label}: partial hanging indent spacer width must be min(marL, |indent|)=24px`)
  }

  // Edge case 6: Non-positive paragraph defTabSz="0" must fall back safely (not "0px")
  {
    const p = renderSingleParagraph(mod, {
      paragraphPPrAttrs: 'defTabSz="0"',
      masterBodyStyleXml: '<p:bodyStyle><a:lvl1pPr defTabSz="685800"/></p:bodyStyle>',
    })
    assert.equal(
      p.style.tabSize,
      '72px',
      `${label}: paragraph defTabSz=0 must fall back to inherited defTabSz (72px)`,
    )
  }
}

function findStyledSpans(rootEl) {
  const spans = []
  function walk(node) {
    if (!node || node.nodeType !== 1) {
      return
    }
    if (node.tagName === 'SPAN' && node.style && typeof node.style.fontFamily === 'string') {
      spans.push(node)
    }
    for (const child of node.children || []) {
      walk(child)
    }
  }
  walk(rootEl)
  return spans
}

function renderRunSpans(mod, spec) {
  const files = buildSyntheticFiles(spec)
  const pres = mod.buildPresentation(files)
  const { element: slideEl } = mod.renderSlide(pres, pres.slides[0])
  return findStyledSpans(slideEl)
}

function parseFontStack(fontFamily) {
  return fontFamily
    .split(',')
    .map((entry) => entry.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
}

function assertNamedBeforeGenerics(stack, namedFont, contextLabel) {
  const namedIdx = stack.indexOf(namedFont)
  assert.ok(
    namedIdx >= 0,
    `${contextLabel}: expected "${namedFont}" in fontFamily stack [${stack.join(', ')}]`,
  )
  for (const generic of ['system-ui', 'sans-serif', 'serif', 'monospace']) {
    const genericIdx = stack.indexOf(generic)
    if (genericIdx >= 0) {
      assert.ok(
        namedIdx < genericIdx,
        `${contextLabel}: expected "${namedFont}" (idx ${namedIdx}) before generic "${generic}" (idx ${genericIdx}) in [${stack.join(', ')}]`,
      )
    }
  }
}

const directEaThemeXml = `<?xml version="1.0" encoding="UTF-8"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="DirectEA">
  <a:themeElements>
    <a:clrScheme name="Office">
      <a:dk1><a:srgbClr val="000000"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
    </a:clrScheme>
    <a:fontScheme name="Office">
      <a:majorFont>
        <a:latin typeface="Calibri Light"/>
        <a:ea typeface="等线 Light"/>
        <a:cs typeface=""/>
      </a:majorFont>
      <a:minorFont>
        <a:latin typeface="Calibri"/>
        <a:ea typeface="等线"/>
        <a:cs typeface=""/>
      </a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Office"><a:fillStyleLst/><a:lnStyleLst/><a:effectStyleLst/><a:bgFillStyleLst/></a:fmtScheme>
  </a:themeElements>
</a:theme>`

const scriptEaThemeXml = `<?xml version="1.0" encoding="UTF-8"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="ScriptEA">
  <a:themeElements>
    <a:clrScheme name="Office">
      <a:dk1><a:srgbClr val="000000"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
    </a:clrScheme>
    <a:fontScheme name="Office">
      <a:majorFont>
        <a:latin typeface="Calibri Light"/>
        <a:ea typeface=""/>
        <a:cs typeface=""/>
        <a:font script="Hans" typeface="DengXian"/>
      </a:majorFont>
      <a:minorFont>
        <a:latin typeface="Calibri"/>
        <a:ea typeface=""/>
        <a:cs typeface=""/>
        <a:font script="Hans" typeface="DengXian"/>
      </a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Office"><a:fillStyleLst/><a:lnStyleLst/><a:effectStyleLst/><a:bgFillStyleLst/></a:fmtScheme>
  </a:themeElements>
</a:theme>`

for (const [label, mod] of bundles) {
  // EA Font Case 1: Explicit +mn-lt and +mn-ea must place named East Asian font before system-ui/sans-serif
  {
    const spans = renderRunSpans(mod, {
      themeXml: directEaThemeXml,
      runsXml: '<a:r><a:rPr lang="zh-CN" sz="1800"><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/></a:rPr><a:t>主题字体测试</a:t></a:r>',
    })
    assert.equal(spans.length, 1, `${label}: expected one run span for +mn-lt/+mn-ea`)
    const stack = parseFontStack(spans[0].style.fontFamily)
    assertNamedBeforeGenerics(stack, '等线', `${label} (+mn-lt/+mn-ea)`)
    assertNamedBeforeGenerics(stack, 'DengXian', `${label} (+mn-lt/+mn-ea alias)`)
  }

  // EA Font Case 2a: No explicit font run must fall back to theme minorFont latin + ea (direct ea)
  {
    const spans = renderRunSpans(mod, {
      themeXml: directEaThemeXml,
      runsXml: '<a:r><a:rPr lang="zh-CN" sz="1800"/><a:t>无显式字体直接东亚回退</a:t></a:r>',
    })
    assert.equal(spans.length, 1, `${label}: expected one run span for direct theme minorFont fallback`)
    const stack = parseFontStack(spans[0].style.fontFamily)
    assertNamedBeforeGenerics(stack, 'Calibri', `${label} (no-font direct theme latin)`)
    assertNamedBeforeGenerics(stack, '等线', `${label} (no-font direct theme ea)`)
  }

  // EA Font Case 2b: No explicit font run must fall back to theme minorFont.scripts (Hans -> DengXian)
  {
    const spans = renderRunSpans(mod, {
      themeXml: scriptEaThemeXml,
      runsXml: '<a:r><a:rPr lang="zh-CN" sz="1800"/><a:t>无显式字体脚本回退</a:t></a:r>',
    })
    assert.equal(spans.length, 1, `${label}: expected one run span for script theme minorFont fallback`)
    const stack = parseFontStack(spans[0].style.fontFamily)
    assertNamedBeforeGenerics(stack, 'Calibri', `${label} (no-font script theme latin)`)
    assertNamedBeforeGenerics(stack, 'DengXian', `${label} (no-font script theme Hans)`)
  }

  // EA Font Case 3: Child run overriding only a:latin must inherit a:ea from lstStyle without mutating siblings
  {
    const spans = renderRunSpans(mod, {
      themeXml: directEaThemeXml,
      shapeLstStyleXml: '<a:lstStyle><a:lvl1pPr><a:defRPr sz="1800"><a:latin typeface="Arial"/><a:ea typeface="Microsoft YaHei"/></a:defRPr></a:lvl1pPr></a:lstStyle>',
      runsXml: '<a:r><a:rPr lang="zh-CN"><a:latin typeface="Calibri"/></a:rPr><a:t>局部覆写西文保留东亚</a:t></a:r>'
        + '<a:r><a:rPr lang="zh-CN"><a:latin typeface=""/></a:rPr><a:t>空typeface不清空继承</a:t></a:r>',
    })
    assert.equal(spans.length, 2, `${label}: expected two run spans for slot inheritance check`)
    const firstStack = parseFontStack(spans[0].style.fontFamily)
    assertNamedBeforeGenerics(firstStack, 'Calibri', `${label} (slot override latin)`)
    assertNamedBeforeGenerics(firstStack, 'Microsoft YaHei', `${label} (slot inherited ea)`)

    const secondStack = parseFontStack(spans[1].style.fontFamily)
    assertNamedBeforeGenerics(secondStack, 'Arial', `${label} (empty typeface keeps inherited latin)`)
    assertNamedBeforeGenerics(secondStack, 'Microsoft YaHei', `${label} (empty typeface keeps inherited ea)`)
  }

  // EA Font Case 4: Latin-only PPTX still ends with system-ui and sans-serif fallbacks
  {
    const spans = renderRunSpans(mod, {
      runsXml: '<a:r><a:rPr lang="en-US" sz="1800"><a:latin typeface="Calibri"/></a:rPr><a:t>Latin Only</a:t></a:r>',
    })
    assert.equal(spans.length, 1, `${label}: expected one run span for Latin-only check`)
    const stack = parseFontStack(spans[0].style.fontFamily)
    assert.equal(stack[0], 'Calibri', `${label}: Latin-only stack must start with Calibri`)
    assert.equal(stack[stack.length - 2], 'system-ui', `${label}: Latin-only stack must retain system-ui near tail`)
    assert.equal(stack[stack.length - 1], 'sans-serif', `${label}: Latin-only stack must end with sans-serif`)
  }
}

console.log('pptx-renderer tab-indent and EA font regression tests passed across node-esm, browser-esm, and cjs')

{
// ---------------------------------------------------------------------------
// Layered clrMapOvr & incremental themeOverride regression tests (3 bundles)
// ---------------------------------------------------------------------------
function findSpanByText(rootEl, text) {
  let found = null
  function walk(node) {
    if (found || !node || node.nodeType !== 1) {
      return
    }
    if (node.tagName === 'SPAN' && node.textContent === text) {
      found = node
      return
    }
    for (const child of node.children || []) {
      walk(child)
    }
  }
  walk(rootEl)
  return found
}

function findChartBorderElement(rootEl) {
  let found = null
  function walk(node) {
    if (found || !node || node.nodeType !== 1) {
      return
    }
    if (node.tagName === 'DIV' && typeof node.style?.border === 'string' && node.style.border.length > 0) {
      found = node
      return
    }
    for (const child of node.children || []) {
      walk(child)
    }
  }
  walk(rootEl)
  return found
}

function buildColorPipelineFiles({
  masterClrMapAttrs = 'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"',
  layoutClrMapOvrXml = '',
  slide1ClrMapOvrXml = '',
  layoutThemeOverrideXml = '',
  slide1ThemeOverrideXml = '',
  includeChartOnSlide1 = false,
} = {}) {
  const presentationXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId2"/>
    <p:sldId id="257" r:id="rId3"/>
  </p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000"/>
</p:presentation>`

  const presentationRelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>`

  const themeXml = `<?xml version="1.0" encoding="UTF-8"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="MasterTheme">
  <a:themeElements>
    <a:clrScheme name="MasterColors">
      <a:dk1><a:srgbClr val="000000"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="1F2937"/></a:dk2>
      <a:lt2><a:srgbClr val="F3F4F6"/></a:lt2>
      <a:accent1><a:srgbClr val="112233"/></a:accent1>
      <a:accent2><a:srgbClr val="224466"/></a:accent2>
      <a:accent3><a:srgbClr val="339944"/></a:accent3>
      <a:accent4><a:srgbClr val="445566"/></a:accent4>
      <a:accent5><a:srgbClr val="556677"/></a:accent5>
      <a:accent6><a:srgbClr val="667788"/></a:accent6>
      <a:hlink><a:srgbClr val="0000FF"/></a:hlink>
      <a:folHlink><a:srgbClr val="800080"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="MasterFonts">
      <a:majorFont><a:latin typeface="Georgia"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Verdana"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="MasterFmt">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`

  const masterXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill></p:bgPr></p:bg>
    <p:spTree/>
  </p:cSld>
  <p:clrMap ${masterClrMapAttrs}/>
</p:sldMaster>`

  const masterRelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`

  const layoutXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree/></p:cSld>
  ${layoutClrMapOvrXml}
</p:sldLayout>`

  const layoutThemeRel = layoutThemeOverrideXml
    ? '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/themeOverride" Target="../theme/themeOverrideLayout.xml"/>'
    : ''
  const layoutRelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
  ${layoutThemeRel}
</Relationships>`

  const chartFrameXml = includeChartOnSlide1
    ? `<p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="5" name="Chart 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="400000" y="2500000"/><a:ext cx="3000000" cy="2000000"/></p:xfrm>
        <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">
          <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rIdChart1"/>
        </a:graphicData></a:graphic>
      </p:graphicFrame>`
    : ''

  const makeSlideXml = (prefix, clrMapOvrXml, extraNodesXml = '') => `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6000000" cy="1800000"/></a:xfrm></p:spPr>
        <p:txBody>
          <a:bodyPr/>
          <a:p>
            <a:r><a:rPr sz="2400"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/></a:rPr><a:t>${prefix}TX1</a:t></a:r>
            <a:r><a:rPr sz="1800"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:rPr><a:t>${prefix}ACCENT1</a:t></a:r>
          </a:p>
        </p:txBody>
      </p:sp>
      ${extraNodesXml}
    </p:spTree>
  </p:cSld>
  ${clrMapOvrXml}
</p:sld>`

  const slide1ThemeRel = slide1ThemeOverrideXml
    ? '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/themeOverride" Target="../theme/themeOverrideSlide1.xml"/>'
    : ''
  const slide1ChartRel = includeChartOnSlide1
    ? '<Relationship Id="rIdChart1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>'
    : ''

  const slide1RelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  ${slide1ThemeRel}
  ${slide1ChartRel}
</Relationships>`

  const slide2RelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`

  const themeOverrides = new Map()
  if (layoutThemeOverrideXml) {
    themeOverrides.set('ppt/theme/themeOverrideLayout.xml', layoutThemeOverrideXml)
  }
  if (slide1ThemeOverrideXml) {
    themeOverrides.set('ppt/theme/themeOverrideSlide1.xml', slide1ThemeOverrideXml)
  }

  const charts = new Map()
  if (includeChartOnSlide1) {
    charts.set(
      'ppt/charts/chart1.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"
              xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <c:clrMapOvr>
    <a:overrideClrMapping accent1="accent3"/>
  </c:clrMapOvr>
  <c:spPr>
    <a:ln w="12700"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:ln>
  </c:spPr>
  <c:chart/>
</c:chartSpace>`,
    )
  }

  return {
    contentTypes: '',
    presentation: presentationXml,
    presentationRels: presentationRelsXml,
    slides: new Map([
      ['ppt/slides/slide1.xml', makeSlideXml('S1_', slide1ClrMapOvrXml, chartFrameXml)],
      ['ppt/slides/slide2.xml', makeSlideXml('S2_', '')],
    ]),
    slideRels: new Map([
      ['ppt/slides/_rels/slide1.xml.rels', slide1RelsXml],
      ['ppt/slides/_rels/slide2.xml.rels', slide2RelsXml],
    ]),
    slideLayouts: new Map([['ppt/slideLayouts/slideLayout1.xml', layoutXml]]),
    slideLayoutRels: new Map([['ppt/slideLayouts/_rels/slideLayout1.xml.rels', layoutRelsXml]]),
    slideMasters: new Map([['ppt/slideMasters/slideMaster1.xml', masterXml]]),
    slideMasterRels: new Map([['ppt/slideMasters/_rels/slideMaster1.xml.rels', masterRelsXml]]),
    themes: new Map([['ppt/theme/theme1.xml', themeXml]]),
    themeOverrides,
    media: new Map(),
    charts,
    chartRels: new Map(),
    chartStyles: new Map(),
    chartColors: new Map(),
    diagramDrawings: new Map(),
  }
}

for (const [label, mod] of bundles) {
  // Case 7: Slide-level clrMapOvr dark inversion (bg1=dk1, tx1=lt1) under lazySlides false & true
  for (const lazySlides of [false, true]) {
    const files = buildColorPipelineFiles({
      slide1ClrMapOvrXml:
        '<p:clrMapOvr><a:overrideClrMapping bg1="dk1" tx1="lt1" bg2="dk2" tx2="lt2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:clrMapOvr>',
    })
    const pres = mod.buildPresentation(files, { lazySlides })
    const { element: slide1El } = mod.renderSlide(pres, pres.slides[0])
    const { element: slide2El } = mod.renderSlide(pres, pres.slides[1])

    assert.equal(
      slide1El.style.backgroundColor.toUpperCase(),
      '#000000',
      `${label} (lazySlides=${lazySlides}): slide1 dark clrMapOvr bg1 must resolve to #000000`,
    )
    const s1Tx1 = findSpanByText(slide1El, 'S1_TX1')
    assert.ok(s1Tx1, `${label}: expected S1_TX1 span`)
    assert.equal(
      s1Tx1.style.color.toUpperCase(),
      '#FFFFFF',
      `${label} (lazySlides=${lazySlides}): slide1 dark clrMapOvr tx1 must resolve to #FFFFFF`,
    )

    assert.equal(
      slide2El.style.backgroundColor.toUpperCase(),
      '#FFFFFF',
      `${label} (lazySlides=${lazySlides}): slide2 without clrMapOvr must stay #FFFFFF`,
    )
    const s2Tx1 = findSpanByText(slide2El, 'S2_TX1')
    assert.ok(s2Tx1, `${label}: expected S2_TX1 span`)
    assert.equal(
      s2Tx1.style.color.toUpperCase(),
      '#000000',
      `${label} (lazySlides=${lazySlides}): slide2 without clrMapOvr tx1 must stay #000000`,
    )
  }

  // Case 8: Layout & slide themeOverride partial clrScheme merge preserves master fonts & immutability
  {
    const files = buildColorPipelineFiles({
      layoutThemeOverrideXml: `<?xml version="1.0" encoding="UTF-8"?>
<a:themeOverride xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <a:clrScheme name="LayoutOvr">
    <a:accent1><a:srgbClr val="AA33CC"/></a:accent1>
  </a:clrScheme>
</a:themeOverride>`,
      slide1ThemeOverrideXml: `<?xml version="1.0" encoding="UTF-8"?>
<a:themeOverride xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <a:clrScheme name="SlideOvr">
    <a:accent1><a:srgbClr val="FF5500"/></a:accent1>
  </a:clrScheme>
</a:themeOverride>`,
    })
    const pres = mod.buildPresentation(files)
    const { element: slide1El } = mod.renderSlide(pres, pres.slides[0])
    const { element: slide2El } = mod.renderSlide(pres, pres.slides[1])

    const s1Accent = findSpanByText(slide1El, 'S1_ACCENT1')
    const s1Tx = findSpanByText(slide1El, 'S1_TX1')
    const s2Accent = findSpanByText(slide2El, 'S2_ACCENT1')
    assert.ok(s1Accent && s1Tx && s2Accent, `${label}: expected themeOverride text spans`)
    assert.equal(
      s1Accent.style.color.toUpperCase(),
      '#FF5500',
      `${label}: slide themeOverride accent1 must override layout and master`,
    )
    assert.equal(
      s2Accent.style.color.toUpperCase(),
      '#AA33CC',
      `${label}: layout themeOverride accent1 must override master on slide without slide themeOverride`,
    )
    assert.ok(
      s1Tx.style.fontFamily.includes('Georgia'),
      `${label}: partial themeOverride without fontScheme must preserve master majorFont (Georgia), got ${s1Tx.style.fontFamily}`,
    )
    assert.ok(
      s1Accent.style.fontFamily.includes('Verdana'),
      `${label}: partial themeOverride without fontScheme must preserve master minorFont (Verdana), got ${s1Accent.style.fontFamily}`,
    )
    assert.equal(
      pres.themes.get('ppt/theme/theme1.xml')?.colorScheme.get('accent1'),
      '112233',
      `${label}: master theme colorScheme must not be mutated by themeOverride merge`,
    )
  }

  // Case 9: Layout explicit identity mapping (accent1="accent1") stops fallthrough to master (accent1="accent2")
  {
    const files = buildColorPipelineFiles({
      masterClrMapAttrs:
        'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent2" accent2="accent1" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"',
      layoutClrMapOvrXml:
        '<p:clrMapOvr><a:overrideClrMapping accent1="accent1"/></p:clrMapOvr>',
    })
    const pres = mod.buildPresentation(files)
    const { element: slide1El } = mod.renderSlide(pres, pres.slides[0])
    const s1Accent = findSpanByText(slide1El, 'S1_ACCENT1')
    assert.ok(s1Accent, `${label}: expected S1_ACCENT1 span for identity mapping test`)
    assert.equal(
      s1Accent.style.color.toUpperCase(),
      '#112233',
      `${label}: layout explicit identity mapping accent1="accent1" must not fall through to master accent1="accent2"`,
    )
  }

  // Case 10: Local container f$ clrMapOvr overrides slide-level clrMapOvr without polluting slide shapes
  {
    const files = buildColorPipelineFiles({
      slide1ClrMapOvrXml:
        '<p:clrMapOvr><a:overrideClrMapping accent1="accent2"/></p:clrMapOvr>',
      includeChartOnSlide1: true,
    })
    const prevRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = () => 0
    try {
      const pres = mod.buildPresentation(files)
      const { element: slide1El } = mod.renderSlide(pres, pres.slides[0])
      const s1Accent = findSpanByText(slide1El, 'S1_ACCENT1')
      assert.ok(s1Accent, `${label}: expected S1_ACCENT1 span alongside chart`)
      assert.equal(
        s1Accent.style.color.toUpperCase(),
        '#224466',
        `${label}: slide shape accent1 must use slide clrMapOvr (accent2=#224466)`,
      )
      const chartBorderEl = findChartBorderElement(slide1El)
      assert.ok(chartBorderEl, `${label}: expected chart container element with border style`)
      assert.ok(
        chartBorderEl.style.border.toUpperCase().includes('#339944'),
        `${label}: chart local f$ clrMapOvr (accent1->accent3=#339944) must override slide clrMapOvr, got ${chartBorderEl.style.border}`,
      )
    } finally {
      globalThis.requestAnimationFrame = prevRaf
    }
  }
}

console.log('pptx-renderer tab-indent and color-pipeline regression tests passed across node-esm, browser-esm, and cjs')

}

{
// ---------------------------------------------------------------------------
// SmartArt diagrams/_rels, data*.xml.rels binding & scoped partRels tests (3 bundles)
// ---------------------------------------------------------------------------
const { default: JSZip } = await import('jszip')

function findAllByTag(rootEl, tagName) {
  const results = []
  function walk(node) {
    if (!node || node.nodeType !== 1) {
      return
    }
    if (node.tagName === tagName) {
      results.push(node)
    }
    for (const child of node.children || []) {
      walk(child)
    }
  }
  walk(rootEl)
  return results
}

function collectAllText(rootEl) {
  return rootEl ? rootEl.textContent : ''
}

function buildSmartArtFixtureParts({
  includeData2Rels = true,
  useWaeSuffix = false,
} = {}) {
  const data2File = useWaeSuffix ? 'data2_wae1.xml' : 'data2.xml'
  const drawing2File = useWaeSuffix ? 'drawing2_wae1.xml' : 'drawing2.xml'
  const pngImage2 = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1])
  const pngOther = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 2])
  const pngNested = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 3])

  const presentationXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000"/>
</p:presentation>`

  const presentationRelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`

  const masterXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree/></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
</p:sldMaster>`

  const layoutXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree/></p:cSld>
</p:sldLayout>`

  const layoutRelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`

  const slideXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
       xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram">
  <p:cSld>
    <p:spTree>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="90" name="SlideCollidingPic"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rId99"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm></p:spPr>
      </p:pic>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="10" name="SmartArt A"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="1000000" y="200000"/><a:ext cx="3600000" cy="2400000"/></p:xfrm>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram">
            <dgm:relIds r:dm="rId10" r:lo="rId11" r:qs="rId12" r:cs="rId13"/>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="20" name="SmartArt B"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="1000000" y="3000000"/><a:ext cx="3600000" cy="2400000"/></p:xfrm>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram">
            <dgm:relIds r:dm="rId20" r:lo="rId21" r:qs="rId22" r:cs="rId23"/>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>
    </p:spTree>
  </p:cSld>
</p:sld>`

  const slideRelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/other.png"/>
  <Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/data1.xml"/>
  <Relationship Id="rId14" Type="http://schemas.microsoft.com/office/2007/relationships/diagramDrawing" Target="../diagrams/drawing1.xml"/>
  <Relationship Id="rId20" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/${data2File}"/>
</Relationships>`

  const drawing1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<dsp:drawing xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram"
             xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <dsp:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="101" name="SmartArtA_Label"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1800000" cy="600000"/></a:xfrm></p:spPr>
      <p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="1600"/><a:t>SMARTART_A_TITLE</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:pic>
      <p:nvPicPr><p:cNvPr id="102" name="SmartArtA_Pic"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
      <p:blipFill><a:blip r:embed="rId99"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
      <p:spPr><a:xfrm><a:off x="0" y="700000"/><a:ext cx="1200000" cy="1200000"/></a:xfrm></p:spPr>
    </p:pic>
    <p:grpSp>
      <p:nvGrpSpPr><p:cNvPr id="103" name="NestedGroup"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr>
        <a:xfrm>
          <a:off x="1400000" y="700000"/><a:ext cx="1200000" cy="1200000"/>
          <a:chOff x="0" y="0"/><a:chExt cx="1200000" cy="1200000"/>
        </a:xfrm>
      </p:grpSpPr>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="104" name="NestedPic"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rId100"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1200000" cy="1200000"/></a:xfrm></p:spPr>
      </p:pic>
    </p:grpSp>
  </dsp:spTree>
</dsp:drawing>`

  const drawing1RelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image2.png"/>
  <Relationship Id="rId100" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/nested.png"/>
</Relationships>`

  const data1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"/>`

  const data2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"
               xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <dgm:extLst>
    <a:ext uri="{C3380CC4-5D6E-409C-BE32-E72D297353CC}">
      <dsp:dataModelExt xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" relId="rIdDraw2"/>
    </a:ext>
  </dgm:extLst>
</dgm:dataModel>`

  const data2RelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdDraw2" Type="http://schemas.microsoft.com/office/2007/relationships/diagramDrawing" Target="${drawing2File}"/>
</Relationships>`

  const drawing2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<dsp:drawing xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram"
             xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <dsp:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="201" name="SmartArtB_Label"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2400000" cy="600000"/></a:xfrm></p:spPr>
      <p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="1600"/><a:t>SMARTART_DATA_RELS_ONLY</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </dsp:spTree>
</dsp:drawing>`

  const diagramDrawings = new Map([
    ['ppt/diagrams/data1.xml', data1Xml],
    [`ppt/diagrams/${data2File}`, data2Xml],
    ['ppt/diagrams/drawing1.xml', drawing1Xml],
    [`ppt/diagrams/${drawing2File}`, drawing2Xml],
  ])
  const diagramRels = new Map([
    ['ppt/diagrams/_rels/drawing1.xml.rels', drawing1RelsXml],
  ])
  if (includeData2Rels) {
    diagramRels.set(`ppt/diagrams/_rels/${data2File}.rels`, data2RelsXml)
  }

  return {
    contentTypes: '',
    presentation: presentationXml,
    presentationRels: presentationRelsXml,
    slides: new Map([['ppt/slides/slide1.xml', slideXml]]),
    slideRels: new Map([['ppt/slides/_rels/slide1.xml.rels', slideRelsXml]]),
    slideLayouts: new Map([['ppt/slideLayouts/slideLayout1.xml', layoutXml]]),
    slideLayoutRels: new Map([['ppt/slideLayouts/_rels/slideLayout1.xml.rels', layoutRelsXml]]),
    slideMasters: new Map([['ppt/slideMasters/slideMaster1.xml', masterXml]]),
    slideMasterRels: new Map(),
    themes: new Map(),
    themeOverrides: new Map(),
    media: new Map([
      ['ppt/media/image2.png', pngImage2],
      ['ppt/media/other.png', pngOther],
      ['ppt/media/nested.png', pngNested],
    ]),
    charts: new Map(),
    chartRels: new Map(),
    chartStyles: new Map(),
    chartColors: new Map(),
    diagramDrawings,
    diagramRels,
  }
}

async function buildSmartArtZipBuffer(options = {}) {
  const parts = buildSmartArtFixtureParts(options)
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
  zip.file('ppt/presentation.xml', parts.presentation)
  zip.file('ppt/_rels/presentation.xml.rels', parts.presentationRels)
  for (const [k, v] of parts.slides) {
    zip.file(k, v)
  }
  for (const [k, v] of parts.slideRels) {
    zip.file(k, v)
  }
  for (const [k, v] of parts.slideLayouts) {
    zip.file(k, v)
  }
  for (const [k, v] of parts.slideLayoutRels) {
    zip.file(k, v)
  }
  for (const [k, v] of parts.slideMasters) {
    zip.file(k, v)
  }
  for (const [k, v] of parts.media) {
    zip.file(k, v)
  }
  for (const [k, v] of parts.diagramDrawings) {
    zip.file(k, v)
  }
  for (const [k, v] of parts.diagramRels) {
    zip.file(k, v)
  }
  const bytes = await zip.generateAsync({ type: 'uint8array' })
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

for (const [label, mod] of bundles) {
  // Case 11: Dual SmartArt end-to-end via parseZip -> buildPresentation -> renderSlide (both lazySlides false/true)
  for (const lazySlides of [false, true]) {
    const zipBuffer = await buildSmartArtZipBuffer({ includeData2Rels: true, useWaeSuffix: false })
    const parsedFiles = await mod.parseZip(zipBuffer)
    assert.ok(
      parsedFiles.diagramRels instanceof Map && parsedFiles.diagramRels.has('ppt/diagrams/_rels/drawing1.xml.rels'),
      `${label}: parseZip must load ppt/diagrams/_rels/drawing1.xml.rels into diagramRels`,
    )
    assert.ok(
      parsedFiles.diagramRels.has('ppt/diagrams/_rels/data2.xml.rels'),
      `${label}: parseZip must load ppt/diagrams/_rels/data2.xml.rels into diagramRels`,
    )

    const pres = mod.buildPresentation(parsedFiles, { lazySlides })
    const mediaUrlCache = new Map()
    const { element: slideEl, dispose } = mod.renderSlide(pres, pres.slides[0], { mediaUrlCache })
    try {
      const fullText = collectAllText(slideEl)
      assert.ok(
        !fullText.includes('Missing image reference'),
        `${label} (lazySlides=${lazySlides}): SmartArt drawing images must not show Missing image reference`,
      )
      assert.ok(
        fullText.includes('SMARTART_DATA_RELS_ONLY'),
        `${label} (lazySlides=${lazySlides}): SmartArt B linked via data2.xml.rels must render SMARTART_DATA_RELS_ONLY`,
      )
      const smartArtATitleMatches = fullText.match(/SMARTART_A_TITLE/g) || []
      assert.equal(
        smartArtATitleMatches.length,
        1,
        `${label} (lazySlides=${lazySlides}): SmartArt A must render exactly once without overwriting SmartArt B`,
      )

      const imgs = findAllByTag(slideEl, 'IMG')
      assert.equal(
        imgs.length,
        3,
        `${label} (lazySlides=${lazySlides}): expected 3 <img> elements (slide pic + SmartArt A pic + nested group pic), got ${imgs.length}`,
      )
      const otherUrl = mediaUrlCache.get('ppt/media/other.png')
      const image2Url = mediaUrlCache.get('ppt/media/image2.png')
      const nestedUrl = mediaUrlCache.get('ppt/media/nested.png')
      assert.ok(otherUrl && image2Url && nestedUrl, `${label}: all three media entries must resolve to distinct URLs`)
      assert.notEqual(image2Url, otherUrl, `${label}: image2.png and other.png must have distinct URLs`)
      const imgSrcs = imgs.map((img) => img.src)
      assert.ok(imgSrcs.includes(otherUrl), `${label}: slide-level rId99 must still resolve to other.png`)
      assert.ok(imgSrcs.includes(image2Url), `${label}: SmartArt A rId99 must resolve to drawing1.xml.rels image2.png`)
      assert.ok(imgSrcs.includes(nestedUrl), `${label}: nested p:grpSp inside SmartArt A must inherit partRels and resolve nested.png`)
    } finally {
      dispose()
      for (const url of mediaUrlCache.values()) {
        URL.revokeObjectURL(url)
      }
    }
  }

  // Case 12: Rust-cloned non-numeric suffix (data2_wae1.xml + data2_wae1.xml.rels -> drawing2_wae1.xml)
  {
    const zipBuffer = await buildSmartArtZipBuffer({ includeData2Rels: true, useWaeSuffix: true })
    const parsedFiles = await mod.parseZip(zipBuffer)
    const pres = mod.buildPresentation(parsedFiles)
    const { element: slideEl, dispose } = mod.renderSlide(pres, pres.slides[0])
    try {
      const fullText = collectAllText(slideEl)
      assert.ok(
        fullText.includes('SMARTART_DATA_RELS_ONLY'),
        `${label}: Rust-cloned data2_wae1.xml.rels must resolve drawing2_wae1.xml`,
      )
      assert.equal(
        (fullText.match(/SMARTART_A_TITLE/g) || []).length,
        1,
        `${label}: SmartArt A must not duplicate onto cloned SmartArt B`,
      )
    } finally {
      dispose()
    }
  }

  // Case 13: Missing drawing2.xml & no data2.xml.rels must NOT hijack SmartArt A's drawing1.xml
  {
    const parts = buildSmartArtFixtureParts({ includeData2Rels: false, useWaeSuffix: false })
    const pres = mod.buildPresentation(parts)
    const { element: slideEl, dispose } = mod.renderSlide(pres, pres.slides[0])
    try {
      const fullText = collectAllText(slideEl)
      assert.equal(
        (fullText.match(/SMARTART_A_TITLE/g) || []).length,
        1,
        `${label}: unresolved SmartArt B must not hijack SmartArt A drawing1.xml`,
      )
      assert.ok(
        !fullText.includes('SMARTART_DATA_RELS_ONLY'),
        `${label}: missing data2.xml.rels should leave SmartArt B empty`,
      )
    } finally {
      dispose()
    }
  }
}

console.log('pptx-renderer SmartArt diagramRels & partRels regression tests passed across node-esm, browser-esm, and cjs')

}
