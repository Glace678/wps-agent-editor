import JSZip from 'jszip'

export async function createMinimalPagedDocx(pageCount = 8): Promise<Uint8Array> {
  const pages = Math.max(2, Math.floor(pageCount))
  const zip = new JSZip()
  const paragraphs = Array.from({ length: pages }, (_, index) => `
    <w:p>
      <w:r><w:t>WPS Agent Editor test page ${index + 1}</w:t></w:r>
      ${index < pages - 1 ? '<w:r><w:br w:type="page"/></w:r>' : ''}
    </w:p>`).join('')

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${paragraphs}
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createMultipageTableDocx(): Promise<Uint8Array> {
  const zip = new JSZip()
  const makeRow = (title: string, count: number, prefix: string) => {
    const ps = [`<w:p><w:r><w:rPr><w:b/><w:sz w:val="26"/></w:rPr><w:t>${title}</w:t></w:r></w:p>`]
    for (let i = 1; i <= count; i++) {
      ps.push(`<w:p><w:pPr><w:spacing w:line="300" w:lineRule="auto"/></w:pPr><w:r><w:t>${prefix} line ${i}: multipage split table click stability verification paragraph.</w:t></w:r></w:p>`)
    }
    return `<w:tr><w:tc><w:tcPr><w:tcW w:w="9026" w:type="dxa"/></w:tcPr>${ps.join('')}</w:tc></w:tr>`
  }
  const tableXml = `<w:tbl><w:tblPr><w:tblW w:w="9026" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="9026"/></w:tblGrid>`
    + makeRow('Section 1', 35, 'S1')
    + makeRow('Section 2', 160, 'S2')
    + makeRow('Section 3', 160, 'S3')
    + makeRow('Section 4', 25, 'S4')
    + '</w:tbl>'

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${tableXml}
        <w:sectPr>
          <w:pgSz w:w="11906" w:h="16838"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

// 1x1 solid #2563eb PNG (scaled to 200x140px via OOXML wp:extent).
const BLUE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg=='

export async function createRightAlignedFloatDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Default Extension="png" ContentType="image/png"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/float-box.png"/>
    </Relationships>`)
  zip.folder('word')?.folder('media')?.file('float-box.png', BLUE_PIXEL_PNG_BASE64, { base64: true })

  const bodyText =
    'Right-aligned floating objects must constrain wrapped body lines to the remaining column width '
    + 'starting from columnOrigin rather than x=0 so that no characters ever collide with the float box. '
    + 'This verification paragraph intentionally repeats across multiple lines beside the 200px floating '
    + 'rectangle on a standard 624px Letter column with 96px margins, and then continues cleanly below '
    + 'the floating object at full column width once the vertical exclusion zone ends. '
    + 'Every wrapped line beside the float should stay strictly to the left of the float left edge.'

  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document
      xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
      xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
      xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
      xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
      <w:body>
        <w:p>
          <w:r>
            <w:drawing>
              <wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="251658240" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">
                <wp:simplePos x="0" y="0"/>
                <wp:positionH relativeFrom="margin"><wp:align>right</wp:align></wp:positionH>
                <wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>
                <wp:extent cx="1905000" cy="1333500"/>
                <wp:effectExtent l="0" t="0" r="0" b="0"/>
                <wp:wrapSquare wrapText="bothSides"/>
                <wp:docPr id="1" name="Right Float Box"/>
                <wp:cNvGraphicFramePr>
                  <a:graphicFrameLocks noChangeAspect="1"/>
                </wp:cNvGraphicFramePr>
                <a:graphic>
                  <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                    <pic:pic>
                      <pic:nvPicPr>
                        <pic:cNvPr id="1" name="float-box.png"/>
                        <pic:cNvPicPr/>
                      </pic:nvPicPr>
                      <pic:blipFill>
                        <a:blip r:embed="rId2"/>
                        <a:stretch><a:fillRect/></a:stretch>
                      </pic:blipFill>
                      <pic:spPr>
                        <a:xfrm>
                          <a:off x="0" y="0"/>
                          <a:ext cx="1905000" cy="1333500"/>
                        </a:xfrm>
                        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                      </pic:spPr>
                    </pic:pic>
                  </a:graphicData>
                </a:graphic>
              </wp:anchor>
            </w:drawing>
          </w:r>
          <w:r><w:t>${bodyText}</w:t></w:r>
        </w:p>
        <w:p><w:r><w:t>${bodyText}</w:t></w:r></w:p>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createOutlineNavigationDocx(pageCount = 20): Promise<Uint8Array> {
  const pages = Math.max(20, Math.floor(pageCount))
  const zip = new JSZip()

  const pageBlocks = Array.from({ length: pages }, (_, index) => {
    const pageNum = index + 1
    let headingXml: string
    if (pageNum === 2 || pageNum === 16) {
      headingXml = `
        <w:p>
          <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
          <w:r><w:t>Duplicate Section</w:t></w:r>
        </w:p>`
    } else if (pageNum === 18) {
      headingXml = `
        <w:p>
          <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
          <w:r><w:t>Chapter 18 Target Heading</w:t></w:r>
        </w:p>`
    } else if (pageNum === 19) {
      headingXml = `
        <w:p>
          <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
          <w:r><w:t xml:space="preserve">Styled </w:t></w:r>
          <w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Split </w:t></w:r>
          <w:r><w:rPr><w:i/></w:rPr><w:t>Heading 19</w:t></w:r>
        </w:p>`
    } else {
      headingXml = `
        <w:p>
          <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
          <w:r><w:t>Chapter ${pageNum} Overview</w:t></w:r>
        </w:p>`
    }

    const bodyParagraph = `
      <w:p>
        <w:r><w:t>Body marker for page ${pageNum} of the outline navigation regression document.</w:t></w:r>
        ${pageNum < pages ? '<w:r><w:br w:type="page"/></w:r>' : ''}
      </w:p>`

    return headingXml + bodyParagraph
  }).join('')

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${pageBlocks}
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
      <w:style w:type="paragraph" w:styleId="Heading1">
        <w:name w:val="heading 1"/>
        <w:basedOn w:val="Normal"/>
        <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
        <w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>
      </w:style>
      <w:style w:type="paragraph" w:styleId="Heading2">
        <w:name w:val="heading 2"/>
        <w:basedOn w:val="Normal"/>
        <w:pPr><w:outlineLvl w:val="1"/></w:pPr>
        <w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createRtlAlignmentAndTabsDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`)

  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:pPr><w:bidi/><w:jc w:val="right"/></w:pPr>
          <w:r><w:rPr><w:rtl/></w:rPr><w:t>ARABIC_EXPLICIT_RIGHT: مرحبا بالعالم هذا نص عربي بمحاذاة لليمين</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr><w:bidi/><w:jc w:val="left"/></w:pPr>
          <w:r><w:rPr><w:rtl/></w:rPr><w:t>ARABIC_EXPLICIT_LEFT: نص عربي بمحاذاة لليسار</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr><w:bidi/></w:pPr>
          <w:r><w:rPr><w:rtl/></w:rPr><w:t>HEBREW_DEFAULT_RTL: שלום עולם פסקה בעברית ללא יישור מפורש</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr><w:jc w:val="left"/></w:pPr>
          <w:r><w:t>LTR_EXPLICIT_LEFT: Standard English left-aligned paragraph.</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr><w:jc w:val="right"/></w:pPr>
          <w:r><w:t>LTR_EXPLICIT_RIGHT: Standard English right-aligned paragraph.</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr>
            <w:bidi/>
            <w:jc w:val="right"/>
            <w:tabs>
              <w:tab w:val="left" w:leader="dot" w:pos="5760"/>
            </w:tabs>
          </w:pPr>
          <w:r><w:rPr><w:rtl/></w:rPr><w:t>RTL_TAB_COL1: البند الأول</w:t></w:r>
          <w:r><w:tab/></w:r>
          <w:r><w:t>123.45</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr>
            <w:bidi/>
            <w:jc w:val="right"/>
            <w:ind w:left="720" w:hanging="360"/>
            <w:tabs>
              <w:tab w:val="left" w:leader="dot" w:pos="4320"/>
            </w:tabs>
          </w:pPr>
          <w:r><w:rPr><w:rtl/></w:rPr><w:t>RTL_INDENT_TAB: الإجمالي</w:t></w:r>
          <w:r><w:tab/></w:r>
          <w:r><w:t>9876.50</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)

  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createCjkWrappingDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  // Narrow page (width = 5040 twips = 3.5in = 336px, margins = 720 twips = 0.5in = 48px each => content width = 240px)
  // so wrapping boundaries are predictable and clearly visible.
  const mixedParagraph =
    'Mixed Latin prefix words before 一段用于验证中英文混排按字符边界折行而不是整体掉到下一行留下大段空白的长中文短语，并且包含英文单词superdoc和后续中文内容。'
  const kinsokuParagraph =
    '禁则测试段落一二三四五六七八九十，继续测试句号和引号组合。”接着测试左括号（括号内的中文说明文字）以及书名号《文档排版规范》的换行效果。'
  const noKinsokuParagraph =
    '关闭禁则测试一二三四五六七八九十，继续测试句号和引号组合。”接着测试左括号（括号内的中文说明文字）以及书名号《文档排版规范》的换行效果。'
  const surrogateParagraph =
    '代理对完整性测试😀🎉🚀𠀀𠀁𠀂测试Emoji与扩展B汉字𠀃𠀄😀🎉🚀在窄栏折行时绝不能被拆分成孤立代理项。'

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>${mixedParagraph}</w:t></w:r></w:p>
        <w:p><w:pPr><w:kinsoku w:val="1"/></w:pPr><w:r><w:t>${kinsokuParagraph}</w:t></w:r></w:p>
        <w:p><w:pPr><w:kinsoku w:val="0"/></w:pPr><w:r><w:t>${noKinsokuParagraph}</w:t></w:r></w:p>
        <w:p><w:r><w:t>${surrogateParagraph}</w:t></w:r></w:p>
        <w:sectPr>
          <w:pgSz w:w="5040" w:h="10080"/>
          <w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createMixedSectionFootnoteDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const footnoteText =
    'Single-column footnote verification sentence: this footnote lives on a full-width 1-column portrait page '
    + 'and must span the full 624px column width rather than being compressed to the narrow width of a later 3-column section.'

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('footnotes.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnote w:type="separator" w:id="-1">
        <w:p><w:r><w:separator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:type="continuationSeparator" w:id="0">
        <w:p><w:r><w:continuationSeparator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:id="1">
        <w:p>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteRef/></w:r>
          <w:r><w:t xml:space="preserve"> ${footnoteText}</w:t></w:r>
        </w:p>
      </w:footnote>
    </w:footnotes>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:r><w:t>Page 1 single-column body paragraph with a footnote reference</w:t></w:r>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="1"/></w:r>
          <w:r><w:t>.</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr>
            <w:sectPr>
              <w:type w:val="nextPage"/>
              <w:pgSz w:w="12240" w:h="15840"/>
              <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
              <w:cols w:num="1" w:space="720"/>
            </w:sectPr>
          </w:pPr>
        </w:p>
        <w:p>
          <w:r><w:t>Section 2 three-column body text that should not compress Section 1 footnotes.</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:type w:val="nextPage"/>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
          <w:cols w:num="3" w:space="720"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createOverflowFootnoteDocx(paragraphCount = 75): Promise<Uint8Array> {
  const zip = new JSZip()
  const count = Math.max(60, Math.floor(paragraphCount))
  const footnoteParagraphs = Array.from({ length: count }, (_, idx) => {
    const lineNum = idx + 1
    const isLast = lineNum === count
    const text = isLast
      ? `FOOTNOTE_OVERFLOW_FINAL_SENTINEL_LINE_${lineNum}: trailing continuation line must be visible without truncation.`
      : `Overflow footnote paragraph ${lineNum}: verifying that long footnotes on the final page spawn continuation pages cleanly.`
    return idx === 0
      ? `<w:p><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> ${text}</w:t></w:r></w:p>`
      : `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
  }).join('')

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('footnotes.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnote w:type="separator" w:id="-1">
        <w:p><w:r><w:separator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:type="continuationSeparator" w:id="0">
        <w:p><w:r><w:continuationSeparator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:id="1">${footnoteParagraphs}</w:footnote>
    </w:footnotes>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:r><w:t>Final document page body paragraph anchoring a multi-page overflow footnote</w:t></w:r>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="1"/></w:r>
          <w:r><w:t>.</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createMultiSectionBreakAndParityDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
      <Override PartName="/word/header2.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
      <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
      <Override PartName="/word/footer2.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rIdHFirst" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
      <Relationship Id="rIdHDefault" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header2.xml"/>
      <Relationship Id="rIdFFirst" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
      <Relationship Id="rIdFDefault" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer2.xml"/>
    </Relationships>`)

  zip.folder('word')?.file('header1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:p><w:r><w:t>CHAPTER-FIRST-HEADER</w:t></w:r></w:p>
    </w:hdr>`)
  zip.folder('word')?.file('header2.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:p><w:r><w:t>CHAPTER-DEFAULT-HEADER</w:t></w:r></w:p>
    </w:hdr>`)
  zip.folder('word')?.file('footer1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:p>
        <w:r><w:t>FIRST-PAGE-NUM:</w:t></w:r>
        <w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>
      </w:p>
    </w:ftr>`)
  zip.folder('word')?.file('footer2.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:p>
        <w:r><w:t>DEFAULT-PAGE-NUM:</w:t></w:r>
        <w:fldSimple w:instr=" PAGE "><w:r><w:t>2</w:t></w:r></w:fldSimple>
      </w:p>
    </w:ftr>`)

  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document
      xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <w:body>
        <w:p>
          <w:r><w:t>SECTION-0-COVER: Single-column cover intro on page 1.</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr>
            <w:sectPr>
              <w:pgSz w:w="12240" w:h="15840"/>
              <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>
            </w:sectPr>
          </w:pPr>
        </w:p>
        <w:p>
          <w:r><w:t>SECTION-1-CONTINUOUS: First column paragraph staying on page 1 without an extra page break.</w:t></w:r>
        </w:p>
        <w:p>
          <w:r><w:t>SECTION-1-CONTINUOUS: Second column paragraph demonstrating continuous mid-page section flow.</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr>
            <w:sectPr>
              <w:type w:val="continuous"/>
              <w:pgSz w:w="12240" w:h="15840"/>
              <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>
              <w:cols w:num="2" w:space="720"/>
            </w:sectPr>
          </w:pPr>
        </w:p>
        <w:p>
          <w:r><w:t>SECTION-2-LANDSCAPE-ODD: Chapter 1 Page 1 content.</w:t></w:r>
          <w:r><w:br w:type="page"/></w:r>
        </w:p>
        <w:p>
          <w:r><w:t>SECTION-2-LANDSCAPE-ODD: Chapter 1 Page 2 content.</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:type w:val="oddPage"/>
          <w:headerReference w:type="first" r:id="rIdHFirst"/>
          <w:headerReference w:type="default" r:id="rIdHDefault"/>
          <w:footerReference w:type="first" r:id="rIdFFirst"/>
          <w:footerReference w:type="default" r:id="rIdFDefault"/>
          <w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>
          <w:pgNumType w:start="1"/>
          <w:titlePg/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createDisplayNumberParityDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`)

  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:r><w:t>DISPLAY-PARITY-S0: Starts on display page 2 (even).</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr>
            <w:sectPr>
              <w:pgSz w:w="12240" w:h="15840"/>
              <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
              <w:pgNumType w:start="2"/>
            </w:sectPr>
          </w:pPr>
        </w:p>
        <w:p>
          <w:r><w:t>DISPLAY-PARITY-S1: Landscape oddPage starts immediately on display page 3.</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:type w:val="oddPage"/>
          <w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createMultilingualScriptFontsDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('theme')?.file('theme1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme">
      <a:themeElements>
        <a:fontScheme name="Office">
          <a:majorFont>
            <a:latin typeface="Calibri Light"/>
            <a:ea typeface=""/>
            <a:cs typeface=""/>
            <a:font script="Hans" typeface="FangSong"/>
            <a:font script="Arab" typeface="Tahoma"/>
          </a:majorFont>
          <a:minorFont>
            <a:latin typeface="Calibri"/>
            <a:ea typeface=""/>
            <a:cs typeface=""/>
            <a:font script="Hans" typeface="KaiTi"/>
            <a:font script="Hant" typeface="PMingLiU"/>
            <a:font script="Jpan" typeface="Yu Mincho"/>
            <a:font script="Hang" typeface="Malgun Gothic"/>
            <a:font script="Arab" typeface="Tahoma"/>
            <a:font script="Hebr" typeface="David"/>
          </a:minorFont>
        </a:fontScheme>
      </a:themeElements>
    </a:theme>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr>
          <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="SimSun" w:cs="Arial"/>
          <w:sz w:val="24"/>
          <w:szCs w:val="24"/>
        </w:rPr>
      </w:style>
    </w:styles>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="SimSun" w:cs="Arial"/>
            </w:rPr>
            <w:t>Bilingual Latin and 中文，标点测试。</w:t>
          </w:r>
        </w:p>
        <w:p>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="SimSun"/>
            </w:rPr>
            <w:t>纯中文段落，包含全角标点《测试》。</w:t>
          </w:r>
        </w:p>
        <w:p>
          <w:r>
            <w:rPr>
              <w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi" w:eastAsiaTheme="minorEastAsia" w:cstheme="minorBidi"/>
            </w:rPr>
            <w:t>Theme CJK 主题字体测试。</w:t>
          </w:r>
        </w:p>
        <w:p>
          <w:pPr><w:bidi/></w:pPr>
          <w:r>
            <w:rPr>
              <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Arial"/>
              <w:rtl/>
            </w:rPr>
            <w:t>مرحبا بالعالم</w:t>
          </w:r>
        </w:p>
        <w:p>
          <w:pPr><w:bidi/></w:pPr>
          <w:r>
            <w:rPr>
              <w:rFonts w:asciiTheme="minorHAnsi" w:cstheme="minorBidi"/>
              <w:rtl/>
            </w:rPr>
            <w:t>שלום עולם</w:t>
          </w:r>
        </w:p>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

/**
 * Creates a 22-page multi-section A4 DOCX fixture:
 * - Section 1: 8 portrait A4 pages (pages 1-8, 210mm x 297mm)
 * - Section 2: 6 landscape A4 pages (pages 9-14, 297mm x 210mm) with full-width
 *   tables spanning near the right edge to verify zero horizontal clipping
 * - Section 3: 8 portrait A4 pages (pages 15-22, 210mm x 297mm)
 */
export async function createMultiSectionA4Docx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const portraitSectPr = `
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/>
    </w:sectPr>`

  const landscapeSectPr = `
    <w:sectPr>
      <w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/>
    </w:sectPr>`

  const makePortraitPages = (startPage: number, count: number, endWithSectionBreak: boolean) => {
    return Array.from({ length: count }, (_, idx) => {
      const pageNum = startPage + idx
      const isLast = idx === count - 1
      const pPr = isLast && endWithSectionBreak ? `<w:pPr>${portraitSectPr}</w:pPr>` : ''
      const pageBreak = !isLast ? '<w:r><w:br w:type="page"/></w:r>' : ''
      return `
        <w:p>
          ${pPr}
          <w:r><w:t>Portrait A4 page ${pageNum} marker</w:t></w:r>
          ${pageBreak}
        </w:p>`
    }).join('')
  }

  // Landscape A4 content width = 16838 - 2*1134 = 14570 twips (~971px).
  // A 3-column table spanning 14000 twips puts the right cell past portrait A4 width (11906 twips).
  const makeLandscapePages = (startPage: number, count: number) => {
    return Array.from({ length: count }, (_, idx) => {
      const pageNum = startPage + idx
      const isLast = idx === count - 1
      const pPr = isLast ? `<w:pPr>${landscapeSectPr}</w:pPr>` : ''
      const pageBreak = !isLast ? '<w:r><w:br w:type="page"/></w:r>' : ''
      const wideTable = `
        <w:tbl>
          <w:tblPr>
            <w:tblW w:w="14000" w:type="dxa"/>
            <w:tblBorders>
              <w:top w:val="single" w:sz="4" w:space="0" w:color="334155"/>
              <w:left w:val="single" w:sz="4" w:space="0" w:color="334155"/>
              <w:bottom w:val="single" w:sz="4" w:space="0" w:color="334155"/>
              <w:right w:val="single" w:sz="4" w:space="0" w:color="334155"/>
              <w:insideH w:val="single" w:sz="4" w:space="0" w:color="334155"/>
              <w:insideV w:val="single" w:sz="4" w:space="0" w:color="334155"/>
            </w:tblBorders>
          </w:tblPr>
          <w:tblGrid>
            <w:gridCol w:w="4500"/>
            <w:gridCol w:w="5000"/>
            <w:gridCol w:w="4500"/>
          </w:tblGrid>
          <w:tr>
            <w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>Landscape A4 page ${pageNum} left</w:t></w:r></w:p></w:tc>
            <w:tc><w:tcPr><w:tcW w:w="5000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>Landscape center column ${pageNum}</w:t></w:r></w:p></w:tc>
            <w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>RIGHT-EDGE-${pageNum}</w:t></w:r></w:p></w:tc>
          </w:tr>
        </w:tbl>`
      return `${wideTable}<w:p>${pPr}${pageBreak}</w:p>`
    }).join('')
  }

  const bodyXml = makePortraitPages(1, 8, true)
    + makeLandscapePages(9, 6)
    + makePortraitPages(15, 8, false)
    + portraitSectPr

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyXml}</w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

/**
 * Creates a 2-page mixed-orientation A4 DOCX fixture:
 * - Page 1: Portrait A4 (11906 x 16838 twips ≈ 794 x 1123px)
 * - Page 2: Landscape A4 (16838 x 11906 twips ≈ 1123 x 794px)
 */
export async function createMixedOrientationDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const portraitSectPr = `
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/>
    </w:sectPr>`

  const landscapeSectPr = `
    <w:sectPr>
      <w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/>
    </w:sectPr>`

  const portraitText =
    'PORTRAIT-PAGE-1: Standard portrait A4 section content spanning across the text body for fit zoom regression verification.'
  const landscapeText =
    'LANDSCAPE-PAGE-2: Wide landscape A4 section content spanning across the full landscape text width so fit page-width, text-width, and whole-page measure this wider page accurately without horizontal overflow.'

  const bodyXml = `
    <w:p>
      <w:r><w:t>${portraitText}</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr>${portraitSectPr}</w:pPr>
      <w:r><w:t>PORTRAIT-PAGE-1-END</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>${landscapeText}</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="14000" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="334155"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="334155"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="334155"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="334155"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="334155"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="334155"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="4500"/>
        <w:gridCol w:w="5000"/>
        <w:gridCol w:w="4500"/>
      </w:tblGrid>
      <w:tr>
        <w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>LANDSCAPE-COL-LEFT</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="5000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>LANDSCAPE-COL-CENTER</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>LANDSCAPE-COL-RIGHT</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    ${landscapeSectPr}`

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyXml}</w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createEachPageFootnoteSectEndEndnoteDocx(options?: {
  footnoteRestart?: 'eachPage' | 'continuous' | 'eachSect'
  endnotePos?: 'sectEnd' | 'docEnd'
}): Promise<Uint8Array> {
  const footnoteRestart = options?.footnoteRestart ?? 'eachPage'
  const endnotePos = options?.endnotePos ?? 'sectEnd'
  const zip = new JSZip()

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
      <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
      <Override PartName="/word/endnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
      <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
      <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('settings.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnotePr>
        <w:numRestart w:val="${footnoteRestart}"/>
      </w:footnotePr>
      <w:endnotePr>
        <w:pos w:val="${endnotePos}"/>
      </w:endnotePr>
    </w:settings>`)
  zip.folder('word')?.file('footnotes.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnote w:type="separator" w:id="-1">
        <w:p><w:r><w:separator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:type="continuationSeparator" w:id="0">
        <w:p><w:r><w:continuationSeparator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:id="1">
        <w:p>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteRef/></w:r>
          <w:r><w:t xml:space="preserve"> FN-PAGE1-FIRST</w:t></w:r>
        </w:p>
      </w:footnote>
      <w:footnote w:id="2">
        <w:p>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteRef/></w:r>
          <w:r><w:t xml:space="preserve"> FN-PAGE2-SHOULD-BE-1</w:t></w:r>
        </w:p>
      </w:footnote>
    </w:footnotes>`)
  zip.folder('word')?.file('endnotes.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:endnote w:type="separator" w:id="-1">
        <w:p><w:r><w:separator/></w:r></w:p>
      </w:endnote>
      <w:endnote w:type="continuationSeparator" w:id="0">
        <w:p><w:r><w:continuationSeparator/></w:r></w:p>
      </w:endnote>
      <w:endnote w:id="1">
        <w:p>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:endnoteRef/></w:r>
          <w:r><w:t xml:space="preserve"> EN-SECT1-SHOULD-BE-ON-SECT1-END</w:t></w:r>
        </w:p>
      </w:endnote>
      <w:endnote w:id="2">
        <w:p>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:endnoteRef/></w:r>
          <w:r><w:t xml:space="preserve"> EN-SECT2-AT-DOC-END</w:t></w:r>
        </w:p>
      </w:endnote>
    </w:endnotes>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:r><w:t>Section 1 Page 1 body text with first footnote</w:t></w:r>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="1"/></w:r>
          <w:r><w:t>.</w:t></w:r>
          <w:r><w:br w:type="page"/></w:r>
        </w:p>
        <w:p>
          <w:r><w:t>Section 1 Page 2 body text with second footnote</w:t></w:r>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="2"/></w:r>
          <w:r><w:t> and section 1 endnote</w:t></w:r>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:endnoteReference w:id="1"/></w:r>
          <w:r><w:t>.</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr>
            <w:sectPr>
              <w:type w:val="nextPage"/>
              <w:pgSz w:w="12240" w:h="15840"/>
              <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
            </w:sectPr>
          </w:pPr>
        </w:p>
        <w:p>
          <w:r><w:t>Section 2 Page 3 body text with section 2 endnote</w:t></w:r>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:endnoteReference w:id="2"/></w:r>
          <w:r><w:t>.</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:type w:val="nextPage"/>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createMultiDigitEachPageFootnoteDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const footnotesXml = Array.from({ length: 10 }, (_, idx) => {
    const id = idx + 1
    const label = id === 10 ? 'FN-TEN-TO-ONE-PAGE2' : `FN-PAGE1-ITEM-${id}`
    return `
      <w:footnote w:id="${id}">
        <w:p>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteRef/></w:r>
          <w:r><w:t xml:space="preserve"> ${label}</w:t></w:r>
        </w:p>
      </w:footnote>`
  }).join('')

  const page1Refs = Array.from({ length: 9 }, (_, idx) => {
    const id = idx + 1
    return `<w:r><w:t xml:space="preserve"> Item${id}</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="${id}"/></w:r>`
  }).join('')

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
      <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
      <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('settings.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnotePr>
        <w:numRestart w:val="eachPage"/>
      </w:footnotePr>
    </w:settings>`)
  zip.folder('word')?.file('footnotes.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnote w:type="separator" w:id="-1">
        <w:p><w:r><w:separator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:type="continuationSeparator" w:id="0">
        <w:p><w:r><w:continuationSeparator/></w:r></w:p>
      </w:footnote>
      ${footnotesXml}
    </w:footnotes>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:r><w:t>Page 1 holds nine footnotes:</w:t></w:r>
          ${page1Refs}
          <w:r><w:br w:type="page"/></w:r>
        </w:p>
        <w:p>
          <w:r><w:t>Page 2 tenth footnote</w:t></w:r>
          <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="10"/></w:r>
          <w:r><w:t>FOLLOWING_TEXT_IMMEDIATELY_AFTER_REF</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:pgSz w:w="12240" w:h="15840"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createCjkJustifyDistributeDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  const pureChineseJustify =
    '中文公文与报告正文通常采用两端对齐排版方式，要求除段落末行之外的每一行汉字都能够均匀拉伸并紧贴左右页边距，避免右侧出现明显的空白参差，同时确保用户在任意两个汉字之间点击时能够精确放置输入光标。'
  const mixedCjkEnglishJustify =
    '在现代办公文档编辑场景中，SuperDoc layout engine 需要同时兼顾中文字符边界与英文单词空格的弹性分配，避免把全部剩余像素倾倒进少数几个 ASCII 空格而造成刺眼的大空洞，确保中英文混排段落自然美观且光标命中精准。'
  const multiLineDistribute =
    '分散对齐用于公文标题或特殊表单段落，要求段落中的每一行包括最后一行在内的全部字符都均匀分布并撑满可用行宽。'
  const latinOnlyJustify =
    'Standard Latin justified paragraphs must continue to distribute remaining line width exclusively across word spaces without introducing unexpected inter-character letter spacing on non-final lines.'

  const bodyXml = `
    <w:p>
      <w:pPr><w:jc w:val="both"/><w:spacing w:after="160"/></w:pPr>
      <w:r><w:t>${pureChineseJustify}</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:jc w:val="both"/><w:spacing w:after="160"/></w:pPr>
      <w:r><w:t>${mixedCjkEnglishJustify}</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:jc w:val="distribute"/><w:spacing w:after="160"/></w:pPr>
      <w:r><w:t>姓名</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:jc w:val="distribute"/><w:spacing w:after="160"/></w:pPr>
      <w:r><w:t>${multiLineDistribute}</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="9000" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="475569"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="475569"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="475569"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="475569"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="475569"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="475569"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="3000"/>
        <w:gridCol w:w="6000"/>
      </w:tblGrid>
      <w:tr>
        <w:tc>
          <w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="distribute"/></w:pPr>
            <w:r><w:t>部门</w:t></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="6000" w:type="dxa"/></w:tcPr>
          <w:p>
            <w:r><w:t>文档引擎研发中心</w:t></w:r>
          </w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:pPr><w:jc w:val="both"/><w:spacing w:before="160"/></w:pPr>
      <w:r><w:t>${latinOnlyJustify}</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  `

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${bodyXml}</w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export interface CjkCircledNumberingDocxOptions {
  footnoteNumFmt?: string
  pageNumFmt?: string
  footerPageInstr?: string
}

export async function createCjkCircledNumberingDocx(
  options: CjkCircledNumberingDocxOptions = {},
): Promise<Uint8Array> {
  const footnoteNumFmt = options.footnoteNumFmt ?? 'decimalEnclosedCircle'
  const pageNumFmt = options.pageNumFmt ?? 'chineseCounting'
  const footerPageInstr = options.footerPageInstr ?? 'PAGE'
  const zip = new JSZip()

  const listDefs: Array<{ id: number; fmt: string; lvlText: string; labelA: string; labelB: string }> = [
    { id: 1, fmt: 'chineseCounting', lvlText: '%1、', labelA: '中文计数项A', labelB: '中文计数项B' },
    { id: 2, fmt: 'chineseCountingThousand', lvlText: '（%1）', labelA: '千位计数项A', labelB: '千位计数项B' },
    { id: 3, fmt: 'chineseLegalSimplified', lvlText: '%1、', labelA: '中文大写项A', labelB: '中文大写项B' },
    { id: 4, fmt: 'ideographTraditional', lvlText: '%1、', labelA: '天干编号项A', labelB: '天干编号项B' },
    { id: 5, fmt: 'ideographZodiac', lvlText: '%1、', labelA: '地支编号项A', labelB: '地支编号项B' },
    { id: 6, fmt: 'decimalEnclosedCircle', lvlText: '%1', labelA: '带圈数字项A', labelB: '带圈数字项B' },
    { id: 7, fmt: 'decimalFullWidth', lvlText: '%1、', labelA: '全角数字项A', labelB: '全角数字项B' },
    { id: 8, fmt: 'unknownCustomFormat', lvlText: '%1.', labelA: '未知格式项A', labelB: '未知格式项B' },
    { id: 9, fmt: 'none', lvlText: '%1.', labelA: '无编号格式项A', labelB: '无编号格式项B' },
    { id: 10, fmt: 'decimal', lvlText: '%1.', labelA: '对照数字项A', labelB: '对照数字项B' },
  ]

  const abstractNumsXml = listDefs.map((def) => `
    <w:abstractNum w:abstractNumId="${def.id}">
      <w:multiLevelType w:val="singleLevel"/>
      <w:lvl w:ilvl="0">
        <w:start w:val="1"/>
        <w:numFmt w:val="${def.fmt}"/>
        <w:lvlText w:val="${def.lvlText}"/>
        <w:lvlJc w:val="left"/>
        <w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr>
      </w:lvl>
    </w:abstractNum>`).join('')

  const numsXml = listDefs.map((def) => `
    <w:num w:numId="${def.id}">
      <w:abstractNumId w:val="${def.id}"/>
    </w:num>`).join('')

  const listParagraphsXml = listDefs.map((def) => `
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${def.id}"/></w:numPr></w:pPr>
      <w:r><w:t>${def.labelA}</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${def.id}"/></w:numPr></w:pPr>
      <w:r><w:t>${def.labelB}</w:t></w:r>
    </w:p>`).join('')

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
      <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
      <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
      <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
      <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
      <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
      <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('numbering.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      ${abstractNumsXml}
      ${numsXml}
    </w:numbering>`)
  zip.folder('word')?.file('settings.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnotePr>
        <w:numFmt w:val="${footnoteNumFmt}"/>
        <w:footnote w:id="-1"/>
        <w:footnote w:id="0"/>
      </w:footnotePr>
    </w:settings>`)
  zip.folder('word')?.file('footnotes.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnote w:type="separator" w:id="-1">
        <w:p><w:r><w:separator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:type="continuationSeparator" w:id="0">
        <w:p><w:r><w:continuationSeparator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:id="1">
        <w:p>
          <w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>
          <w:r><w:t xml:space="preserve"> 第一条脚注说明文本</w:t></w:r>
        </w:p>
      </w:footnote>
      <w:footnote w:id="2">
        <w:p>
          <w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>
          <w:r><w:t xml:space="preserve"> 第二条脚注说明文本</w:t></w:r>
        </w:p>
      </w:footnote>
    </w:footnotes>`)

  zip.folder('word')?.file('footer1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:p>
        <w:pPr><w:jc w:val="center"/></w:pPr>
        <w:r><w:t xml:space="preserve">第 </w:t></w:r>
        <w:r><w:fldChar w:fldCharType="begin"/></w:r>
        <w:r><w:instrText xml:space="preserve"> ${footerPageInstr} </w:instrText></w:r>
        <w:r><w:fldChar w:fldCharType="separate"/></w:r>
        <w:r><w:t>1</w:t></w:r>
        <w:r><w:fldChar w:fldCharType="end"/></w:r>
        <w:r><w:t xml:space="preserve"> 页</w:t></w:r>
      </w:p>
    </w:ftr>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <w:body>
        <w:p>
          <w:r><w:t>东亚与带圈编号全管线回归测试</w:t></w:r>
        </w:p>
        ${listParagraphsXml}
        <w:p>
          <w:r><w:t>正文引注甲</w:t></w:r>
          <w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="1"/></w:r>
          <w:r><w:t>与正文引注乙</w:t></w:r>
          <w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="2"/></w:r>
        </w:p>
        <w:p>
          <w:r><w:br w:type="page"/></w:r>
        </w:p>
        <w:p>
          <w:r><w:t>第二页正文内容，用于验证中文页码跨页递增。</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:footerReference w:type="default" r:id="rId5"/>
          <w:pgSz w:w="11906" w:h="16838"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:footer="720"/>
          <w:pgNumType w:fmt="${pageNumFmt}"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr>
      </w:style>
      <w:style w:type="character" w:styleId="FootnoteReference">
        <w:name w:val="footnote reference"/>
        <w:rPr><w:vertAlign w:val="superscript"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createFootnotePositionDocx(
  position: 'beneathText' | 'pageBottom',
): Promise<Uint8Array> {
  const zip = new JSZip()

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
      <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
      <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('settings.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnotePr>
        <w:pos w:val="${position}"/>
        <w:footnote w:id="-1"/>
        <w:footnote w:id="0"/>
      </w:footnotePr>
    </w:settings>`)
  zip.folder('word')?.file('footnotes.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnote w:type="separator" w:id="-1">
        <w:p><w:r><w:separator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:type="continuationSeparator" w:id="0">
        <w:p><w:r><w:continuationSeparator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:id="1">
        <w:p>
          <w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>
          <w:r><w:t xml:space="preserve"> FN-POS-BODY-${position}: Short page footnote positioned with ${position}.</w:t></w:r>
        </w:p>
      </w:footnote>
    </w:footnotes>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:r><w:t>BODY-LAST-LINE-${position}: Short page body paragraph with footnote</w:t></w:r>
          <w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="1"/></w:r>
          <w:r><w:t>.</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:pgSz w:w="11906" w:h="16838"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
      <w:style w:type="character" w:styleId="FootnoteReference">
        <w:name w:val="footnote reference"/>
        <w:rPr><w:vertAlign w:val="superscript"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

export async function createSectionFootnotePositionDocx(): Promise<Uint8Array> {
  const zip = new JSZip()

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
      <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
    </Types>`)
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`)
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
      <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
    </Relationships>`)
  zip.folder('word')?.file('settings.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnotePr>
        <w:pos w:val="pageBottom"/>
        <w:footnote w:id="-1"/>
        <w:footnote w:id="0"/>
      </w:footnotePr>
    </w:settings>`)
  zip.folder('word')?.file('footnotes.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnote w:type="separator" w:id="-1">
        <w:p><w:r><w:separator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:type="continuationSeparator" w:id="0">
        <w:p><w:r><w:continuationSeparator/></w:r></w:p>
      </w:footnote>
      <w:footnote w:id="1">
        <w:p>
          <w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>
          <w:r><w:t xml:space="preserve"> SECT1-FN-BENEATH-TEXT</w:t></w:r>
        </w:p>
      </w:footnote>
      <w:footnote w:id="2">
        <w:p>
          <w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>
          <w:r><w:t xml:space="preserve"> SECT2-FN-PAGE-BOTTOM</w:t></w:r>
        </w:p>
      </w:footnote>
    </w:footnotes>`)
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:r><w:t>SECT1-BODY-LINE: Section 1 overrides doc pageBottom with beneathText</w:t></w:r>
          <w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="1"/></w:r>
          <w:r><w:t>.</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr>
            <w:sectPr>
              <w:type w:val="nextPage"/>
              <w:footnotePr>
                <w:pos w:val="beneathText"/>
              </w:footnotePr>
              <w:pgSz w:w="11906" w:h="16838"/>
              <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
            </w:sectPr>
          </w:pPr>
        </w:p>
        <w:p>
          <w:r><w:t>SECT2-BODY-LINE: Section 2 inherits doc-level pageBottom</w:t></w:r>
          <w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="2"/></w:r>
          <w:r><w:t>.</w:t></w:r>
        </w:p>
        <w:sectPr>
          <w:type w:val="nextPage"/>
          <w:pgSz w:w="11906" w:h="16838"/>
          <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        </w:sectPr>
      </w:body>
    </w:document>`)
  zip.folder('word')?.file('styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:name w:val="Normal"/>
        <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
      </w:style>
      <w:style w:type="character" w:styleId="FootnoteReference">
        <w:name w:val="footnote reference"/>
        <w:rPr><w:vertAlign w:val="superscript"/></w:rPr>
      </w:style>
    </w:styles>`)

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}
