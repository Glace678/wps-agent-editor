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

console.log('pptx-renderer tab-indent regression tests passed across node-esm, browser-esm, and cjs')
