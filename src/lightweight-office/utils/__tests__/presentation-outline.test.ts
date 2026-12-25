import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import {
  buildPresentation,
  buildTextIndex,
  materializeSlideNodes,
  type PptxFiles,
  type PresentationData,
  type TextIndexEntry,
} from '@aiden0z/pptx-renderer'
import { buildPresentationOutline } from '../presentation-outline'

interface SimpleAttr {
  name: string
  localName: string
  value: string
  namespaceURI: string | null
}

class SimpleElement {
  readonly tagName: string
  readonly localName: string
  readonly attributes: SimpleAttr[] = []
  readonly children: SimpleElement[] = []
  private readonly textParts: string[] = []
  private readonly attrMap = new Map<string, string>()
  private readonly nsMap = new Map<string, string>()
  parent: SimpleElement | null = null

  constructor(tagName: string, attrs: Array<[string, string]>) {
    this.tagName = tagName
    const colon = tagName.indexOf(':')
    this.localName = colon >= 0 ? tagName.slice(colon + 1) : tagName
    for (const [name, value] of attrs) {
      if (name === 'xmlns') {
        this.nsMap.set('', value)
      } else if (name.startsWith('xmlns:')) {
        this.nsMap.set(name.slice(6), value)
      }
      this.attrMap.set(name, value)
    }
    for (const [name, value] of attrs) {
      const idx = name.indexOf(':')
      const prefix = idx >= 0 ? name.slice(0, idx) : ''
      const localName = idx >= 0 ? name.slice(idx + 1) : name
      const namespaceURI = prefix && prefix !== 'xmlns' ? (this.nsMap.get(prefix) ?? null) : null
      this.attributes.push({ name, localName, value, namespaceURI })
    }
  }

  appendChild(child: SimpleElement): void {
    child.parent = this
    this.children.push(child)
  }

  appendText(text: string): void {
    this.textParts.push(text)
  }

  hasAttribute(name: string): boolean {
    return this.attrMap.has(name)
  }

  getAttribute(name: string): string | null {
    return this.attrMap.get(name) ?? null
  }

  lookupNamespaceURI(prefix: string | null): string | null {
    const key = prefix ?? ''
    let current: SimpleElement | null = this
    while (current) {
      const found = current.nsMap.get(key)
      if (found !== undefined) return found
      current = current.parent
    }
    return null
  }

  get textContent(): string {
    let out = this.textParts.join('')
    for (const child of this.children) {
      out += child.textContent
    }
    return out
  }
}

function decodeTestEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e: string) => {
    if (e.startsWith('#x') || e.startsWith('#X')) return String.fromCodePoint(Number.parseInt(e.slice(2), 16))
    if (e.startsWith('#')) return String.fromCodePoint(Number.parseInt(e.slice(1), 10))
    if (e === 'amp') return '&'
    if (e === 'lt') return '<'
    if (e === 'gt') return '>'
    if (e === 'quot') return '"'
    if (e === 'apos') return "'"
    return m
  })
}

function parseSimpleXmlDocument(xml: string): {
  documentElement: SimpleElement | null
  querySelector: (selector: string) => SimpleElement | null
} {
  const stack: SimpleElement[] = []
  let root: SimpleElement | null = null
  let pos = 0

  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos)
    if (lt < 0) {
      if (stack.length > 0) stack[stack.length - 1].appendText(decodeTestEntities(xml.slice(pos)))
      break
    }
    if (lt > pos && stack.length > 0) {
      stack[stack.length - 1].appendText(decodeTestEntities(xml.slice(pos, lt)))
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4)
      if (end < 0) break
      pos = end + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9)
      if (end < 0) break
      if (stack.length > 0) stack[stack.length - 1].appendText(xml.slice(lt + 9, end))
      pos = end + 3
      continue
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2)
      if (end < 0) break
      pos = end + 2
      continue
    }
    if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2)
      if (end < 0) break
      pos = end + 1
      continue
    }

    let gt = -1
    let quote: string | null = null
    for (let i = lt + 1; i < xml.length; i++) {
      const ch = xml[i]
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        gt = i
        break
      }
    }
    if (gt < 0) break

    if (xml[lt + 1] === '/') {
      stack.pop()
      pos = gt + 1
      continue
    }

    const selfClosing = xml[gt - 1] === '/'
    const inner = xml.slice(lt + 1, selfClosing ? gt - 1 : gt).trim()
    const spaceIdx = inner.search(/\s/)
    const tagName = spaceIdx >= 0 ? inner.slice(0, spaceIdx) : inner
    const attrSlice = spaceIdx >= 0 ? inner.slice(spaceIdx) : ''
    const attrs: Array<[string, string]> = []
    const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
    let match: RegExpExecArray | null
    while ((match = attrRe.exec(attrSlice)) !== null) {
      attrs.push([match[1], decodeTestEntities(match[2] ?? match[3] ?? '')])
    }

    const el = new SimpleElement(tagName, attrs)
    if (stack.length > 0) {
      stack[stack.length - 1].appendChild(el)
    } else if (!root) {
      root = el
    }
    if (!selfClosing) {
      stack.push(el)
    }
    pos = gt + 1
  }

  return {
    documentElement: root,
    querySelector: () => null,
  }
}

if (typeof globalThis.DOMParser === 'undefined') {
  class NodeTestDOMParser {
    parseFromString(xml: string, _mimeType: string) {
      return parseSimpleXmlDocument(xml)
    }
  }
  Object.defineProperty(globalThis, 'DOMParser', {
    value: NodeTestDOMParser,
    configurable: true,
    writable: true,
  })
}

const XML_NS = [
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"',
].join(' ')

const LAYOUT_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout ${XML_NS} type="obj" preserve="1">
  <p:cSld name="Title and Content">
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Layout Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title" idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="8229600" cy="1143000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Layout Title Placeholder</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Layout Footer"/><p:cNvSpPr/><p:nvPr><p:ph type="ftr" idx="11"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="457200" y="6000000"/><a:ext cx="4000000" cy="300000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Layout Footer Placeholder</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="4" name="Layout Slide Number"/><p:cNvSpPr/><p:nvPr><p:ph type="sldNum" idx="12"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="6000000" y="6000000"/><a:ext cx="1000000" cy="300000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>#</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="5" name="Layout Date"/><p:cNvSpPr/><p:nvPr><p:ph type="dt" idx="10"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="0" y="6000000"/><a:ext cx="1000000" cy="300000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Date</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sldLayout>`

const MASTER_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster ${XML_NS}>
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Master Center Title"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle" idx="20"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="8229600" cy="1143000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Master Title</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
</p:sldMaster>`

function buildDeckFiles(slideXmls: string[]): PptxFiles {
  const sldIds = slideXmls
    .map((_, idx) => `<p:sldId id="${256 + idx}" r:id="rId${idx + 1}"/>`)
    .join('')
  const presRels = slideXmls
    .map(
      (_, idx) =>
        `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${idx + 1}.xml"/>`,
    )
    .join('')

  const slides = new Map<string, string>()
  const slideRels = new Map<string, string>()
  slideXmls.forEach((xml, idx) => {
    const num = idx + 1
    slides.set(`ppt/slides/slide${num}.xml`, xml)
    slideRels.set(
      `ppt/slides/_rels/slide${num}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`,
    )
  })

  return {
    contentTypes: '',
    presentation: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation ${XML_NS}>
  <p:sldIdLst>${sldIds}</p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000"/>
</p:presentation>`,
    presentationRels: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels}</Relationships>`,
    slides,
    slideRels,
    slideLayouts: new Map([['ppt/slideLayouts/slideLayout1.xml', LAYOUT_XML]]),
    slideLayoutRels: new Map([
      [
        'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`,
      ],
    ]),
    slideMasters: new Map([['ppt/slideMasters/slideMaster1.xml', MASTER_XML]]),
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

function normalizeLegacyOutlineText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

function buildLegacyOutline(presentation: PresentationData): Array<{ title: string; body: string }> {
  const bySlide = new Map<number, TextIndexEntry[]>()
  for (const entry of buildTextIndex(presentation)) {
    const bucket = bySlide.get(entry.slideIndex)
    if (bucket) bucket.push(entry)
    else bySlide.set(entry.slideIndex, [entry])
  }

  return presentation.slides.map((slide, slideIndex) => {
    const slidePathPrefix = `slides/${slideIndex}/nodes/`
    const titleNodeIds = new Set(
      slide.nodes
        .filter((node) => ['title', 'ctrTitle'].includes(node.placeholder?.type ?? ''))
        .map((node) => node.id),
    )
    const excludedNodeIds = new Set(
      slide.nodes
        .filter((node) => ['dt', 'ftr', 'sldNum'].includes(node.placeholder?.type ?? ''))
        .map((node) => node.id),
    )
    const entries = (bySlide.get(slideIndex) ?? [])
      .filter((entry) => entry.nodePath.startsWith(slidePathPrefix) && !excludedNodeIds.has(entry.nodeId))
      .map((entry) => ({ ...entry, text: normalizeLegacyOutlineText(entry.text) }))
      .filter((entry) => entry.text)

    const titleEntry = entries.find((entry) => titleNodeIds.has(entry.nodeId))
    if (titleEntry) {
      return {
        title: titleEntry.text.replace(/\n+/g, ' '),
        body: entries
          .filter((entry) => entry.nodePath !== titleEntry.nodePath)
          .map((entry) => entry.text)
          .join('\n'),
      }
    }

    const [fallbackTitleEntry, ...remainingEntries] = entries
    const [title = '', ...fallbackBody] = fallbackTitleEntry?.text.split('\n') ?? []
    return {
      title,
      body: [...fallbackBody, ...remainingEntries.map((entry) => entry.text)]
        .filter(Boolean)
        .join('\n'),
    }
  })
}

function makeRichSlideXml(slideNumber: number): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${XML_NS}>
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <!-- Layout-inherited title placeholder (omits type, matches layout idx="1") -->
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title ${slideNumber}"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody>
          <a:bodyPr/><a:lstStyle/>
          <a:p><a:r><a:t>Slide ${slideNumber} &amp; Overview</a:t></a:r><a:br/><a:r><a:t><![CDATA[Q4 <Targets>]]></a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <!-- Body shape with tab, field, and entity -->
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Body ${slideNumber}"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="2"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody>
          <a:bodyPr/><a:lstStyle/>
          <a:p><a:r><a:t>Revenue</a:t></a:r><a:tab/><a:fld id="{1234}" type="slidenum"><a:t>+18%</a:t></a:fld></a:p>
          <a:p><a:r><a:t>Key milestone &#x2014; launch</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <!-- Nested grpSp -->
      <p:grpSp>
        <p:nvGrpSpPr><p:cNvPr id="10" name="Outer Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
        <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="11" name="Grouped Callout"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
          <p:spPr/>
          <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Grouped item ${slideNumber}</a:t></a:r></a:p></p:txBody>
        </p:sp>
        <p:grpSp>
          <p:nvGrpSpPr><p:cNvPr id="12" name="Inner Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
          <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="500" cy="500"/><a:chOff x="0" y="0"/><a:chExt cx="500" cy="500"/></a:xfrm></p:grpSpPr>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="13" name="Deep Shape"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
            <p:spPr/>
            <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Nested deep note ${slideNumber}</a:t></a:r></a:p></p:txBody>
          </p:sp>
        </p:grpSp>
      </p:grpSp>
      <!-- Table -->
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="20" name="Metrics Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="100" y="100"/><a:ext cx="2000" cy="1000"/></p:xfrm>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
            <a:tbl>
              <a:tblPr/>
              <a:tblGrid><a:gridCol w="1000"/><a:gridCol w="1000"/></a:tblGrid>
              <a:tr h="500">
                <a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Metric</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
                <a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Value ${slideNumber}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
              </a:tr>
            </a:tbl>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>
      <!-- Layout-inherited footer, slide number, and explicit date (all must be skipped) -->
      <p:sp>
        <p:nvSpPr><p:cNvPr id="30" name="Inherited Footer"/><p:cNvSpPr/><p:nvPr><p:ph idx="11"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Confidential Footer</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="31" name="Inherited SlideNum"/><p:cNvSpPr/><p:nvPr><p:ph idx="12"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${slideNumber}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="32" name="Explicit Date"/><p:cNvSpPr/><p:nvPr><p:ph type="dt"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>2026-12-25</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

test('parity: lazy sourceXml outline matches legacy buildTextIndex without materializing slides', () => {
  const slideXmls = [
    // Slide 1: rich slide with layout-inherited title/footer/sldNum, explicit dt, nested grpSp, and a:tbl
    makeRichSlideXml(1),
    // Slide 2: explicit ctrTitle after body shape (title must still be picked over body)
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${XML_NS}>
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Subtitle"/><p:cNvSpPr/><p:nvPr><p:ph type="subTitle"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Subtitle line</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Center Title"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Centered</a:t></a:r></a:p><a:p><a:r><a:t>Hero Title</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
    // Slide 3: no title placeholder -> fallback splits first shape's first line as title
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${XML_NS}>
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Notes Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Fallback Heading</a:t></a:r></a:p><a:p><a:r><a:t>Second line detail</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Extra Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Additional note</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
    // Slide 4: master-inherited title (idx="20" is only defined on master)
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${XML_NS}>
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Body First"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Body text before master title</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Master Inherited Title"/><p:cNvSpPr/><p:nvPr><p:ph idx="20"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Inherited Master Title</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
    // Slide 5: empty slide
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${XML_NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sld>`,
  ]

  const files = buildDeckFiles(slideXmls)
  const lazyPresentation = buildPresentation(files, { lazySlides: true })
  const legacyPresentation = buildPresentation(files, { lazySlides: true })

  const lazyOutline = buildPresentationOutline(lazyPresentation)
  const legacyOutline = buildLegacyOutline(legacyPresentation)

  assert.deepEqual(lazyOutline, legacyOutline)

  for (const slide of lazyPresentation.slides) {
    assert.equal(slide.nodesMaterialized, false, `slide ${slide.index} must stay unmaterialized`)
    assert.equal(slide.nodes.length, 0, `slide ${slide.index} nodes must remain empty`)
    assert.equal(typeof slide.sourceXml, 'string', `slide ${slide.index} sourceXml must remain intact`)
  }
})

test('mixed deck: materialized slides use sparse single-slide buildTextIndex while lazy slides stay unmaterialized', () => {
  const files = buildDeckFiles([makeRichSlideXml(1), makeRichSlideXml(2), makeRichSlideXml(3)])
  const presentation = buildPresentation(files, { lazySlides: true })

  // Materialize only slide 1 and mutate its title node to simulate an in-memory edit
  materializeSlideNodes(presentation, presentation.slides[1])
  assert.equal(presentation.slides[1].nodesMaterialized, true)
  const titleNode = presentation.slides[1].nodes.find((node) => node.placeholder?.type === 'title')
  assert.ok(titleNode && titleNode.nodeType === 'shape' && titleNode.textBody)
  titleNode.textBody.paragraphs[0].runs = [{ text: 'Edited Materialized Title' }]

  const outline = buildPresentationOutline(presentation)
  assert.equal(outline[1].title, 'Edited Materialized Title')
  assert.equal(outline[0].title, 'Slide 1 & Overview Q4 <Targets>')
  assert.equal(outline[2].title, 'Slide 3 & Overview Q4 <Targets>')

  assert.equal(presentation.slides[0].nodesMaterialized, false)
  assert.equal(presentation.slides[1].nodesMaterialized, true)
  assert.equal(presentation.slides[2].nodesMaterialized, false)
})

test('fallback: slide without sourceXml falls back safely to sparse single-slide buildTextIndex', () => {
  const files = buildDeckFiles([makeRichSlideXml(1), makeRichSlideXml(2)])
  const presentation = buildPresentation(files, { lazySlides: false })
  presentation.slides[0].sourceXml = undefined
  presentation.slides[0].nodesMaterialized = undefined

  const outline = buildPresentationOutline(presentation)
  assert.equal(outline[0].title, 'Slide 1 & Overview Q4 <Targets>')
  assert.equal(outline[1].title, 'Slide 2 & Overview Q4 <Targets>')
})

test('performance A/B: 100-slide lazy deck keeps 0 materialized slides and beats legacy median & p95', () => {
  const slideCount = 100
  const runs = 7
  const slideXmls = Array.from({ length: slideCount }, (_, idx) => makeRichSlideXml(idx + 1))
  const files = buildDeckFiles(slideXmls)

  const legacyDurations: number[] = []
  const lazyDurations: number[] = []
  let legacyMaterialized = 0
  let lazyMaterialized = 0
  let legacySnapshot: Array<{ title: string; body: string }> = []
  let lazySnapshot: Array<{ title: string; body: string }> = []

  // Warm up both code paths once so JIT compilation does not skew p95.
  buildLegacyOutline(buildPresentation(files, { lazySlides: true }))
  buildPresentationOutline(buildPresentation(files, { lazySlides: true }))

  for (let run = 0; run < runs; run++) {
    const legacyPres = buildPresentation(files, { lazySlides: true })
    const t0 = performance.now()
    legacySnapshot = buildLegacyOutline(legacyPres)
    legacyDurations.push(performance.now() - t0)
    legacyMaterialized = legacyPres.slides.filter((s) => s.nodesMaterialized === true).length

    const lazyPres = buildPresentation(files, { lazySlides: true })
    const t1 = performance.now()
    lazySnapshot = buildPresentationOutline(lazyPres)
    lazyDurations.push(performance.now() - t1)
    lazyMaterialized = lazyPres.slides.filter((s) => s.nodesMaterialized === true).length
  }

  assert.deepEqual(lazySnapshot, legacySnapshot)
  assert.equal(legacyMaterialized, slideCount)
  assert.equal(lazyMaterialized, 0)

  const sortedLegacy = [...legacyDurations].sort((a, b) => a - b)
  const sortedLazy = [...lazyDurations].sort((a, b) => a - b)
  const legacyMedian = percentile(sortedLegacy, 50)
  const legacyP95 = percentile(sortedLegacy, 95)
  const lazyMedian = percentile(sortedLazy, 50)
  const lazyP95 = percentile(sortedLazy, 95)

  console.log(
    `[presentation-outline A/B 100 slides x ${runs} runs] `
      + `legacy: median=${legacyMedian.toFixed(2)}ms p95=${legacyP95.toFixed(2)}ms materialized=${legacyMaterialized}/${slideCount} | `
      + `lazy: median=${lazyMedian.toFixed(2)}ms p95=${lazyP95.toFixed(2)}ms materialized=${lazyMaterialized}/${slideCount}`,
  )

  assert.ok(
    lazyMedian < legacyMedian,
    `Expected lazy median (${lazyMedian.toFixed(2)}ms) < legacy median (${legacyMedian.toFixed(2)}ms)`,
  )
  assert.ok(
    lazyP95 < legacyP95,
    `Expected lazy p95 (${lazyP95.toFixed(2)}ms) < legacy p95 (${legacyP95.toFixed(2)}ms)`,
  )
})
