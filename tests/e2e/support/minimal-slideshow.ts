import JSZip from 'jszip'

/** A local OOXML example with one on-click entrance and no embedded assets. */
export async function makeSlideshow(count = 2): Promise<number[]> {
  const zip = new JSZip()
  const numbers = Array.from({length:count}, (_,i) => i+1)
  const od = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const ppt = 'http://schemas.openxmlformats.org/presentationml/2006/main'
  const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main'
  const rel = (id: string, type: string, target: string) => `<Relationship Id="${id}" Type="${od}/${type}" Target="${target}"/>`
  const relationships = (...links: string[]) => '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + links.join('') + '</Relationships>'
  const mime = 'application/vnd.openxmlformats-officedocument.presentationml.'
  const override = (path: string, kind: string) => `<Override PartName="/ppt/${path}" ContentType="${mime}${kind}+xml"/>`
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' + [
    override('presentation.xml','presentation.main'),override('slideMasters/slideMaster1.xml','slideMaster'),
    override('slideLayouts/slideLayout1.xml','slideLayout'),...numbers.map(i => override(`slides/slide${i}.xml`, 'slide')),
  ].join('')+'</Types>')
  zip.file('_rels/.rels',relationships(rel('doc','officeDocument','ppt/presentation.xml')))
  const ns = `xmlns:p="${ppt}" xmlns:a="${drawing}" xmlns:r="${od}"`
  zip.file('ppt/presentation.xml',`<p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="m"/></p:sldMasterIdLst><p:sldIdLst>${numbers.map(i => `<p:sldId id="${255+i}" r:id="s${i}"/>`).join('')}</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`)
  zip.file('ppt/_rels/presentation.xml.rels',relationships(rel('m','slideMaster','slideMasters/slideMaster1.xml'),...numbers.map(i => rel('s'+i, 'slide', `slides/slide${i}.xml`))))
  const group = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
  const empty = '<p:cSld><p:spTree>'+group+'</p:spTree></p:cSld>'
  zip.file('ppt/slideMasters/slideMaster1.xml',`<p:sldMaster ${ns}>${empty}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="l"/></p:sldLayoutIdLst></p:sldMaster>`)
  zip.file('ppt/slideMasters/_rels/slideMaster1.xml.rels',relationships(rel('l','slideLayout','../slideLayouts/slideLayout1.xml')))
  zip.file('ppt/slideLayouts/slideLayout1.xml',`<p:sldLayout ${ns} type="blank">${empty}</p:sldLayout>`)
  zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels',relationships(rel('m','slideMaster','../slideMasters/slideMaster1.xml')))
  const timing = '<p:timing><p:tnLst><p:par><p:cTn id="1" nodeType="clickEffect" presetClass="entr"><p:childTnLst><p:set><p:cBhvr><p:tgtEl><p:spTgt spid="3"/></p:tgtEl></p:cBhvr></p:set></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>'
  for (const index of numbers) {
    const word = ['Animated first body', 'Second page body'][index-1] ?? `Page ${index} body`
    const shape = '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="600000" y="600000"/><a:ext cx="6500000" cy="1300000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2400"/><a:t>'+word+'</a:t></a:r></a:p></p:txBody></p:sp>'
    zip.file(`ppt/slides/slide${index}.xml`,`<p:sld ${ns}><p:cSld><p:spTree>${group}${shape}</p:spTree></p:cSld>${index===1?timing:''}</p:sld>`)
    zip.file(`ppt/slides/_rels/slide${index}.xml.rels`,relationships(rel('l','slideLayout','../slideLayouts/slideLayout1.xml')))
  }
  return Array.from(await zip.generateAsync({type:'uint8array',compression:'DEFLATE'}))
}
