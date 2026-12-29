import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { PptxViewer } from '@aiden0z/pptx-renderer'
import {
  PresentationMotionController,
  preparePresentationAnimations,
  runNextPresentationAnimation,
} from '../src/lightweight-office/editors/presentation-animation'

interface DomEnv {
  document: Document
  cleanup: () => void
}

function createDomEnv(html = '<main></main>'): DomEnv {
  const dom = new JSDOM(html, { url: 'http://localhost/' })
  const globals: Record<string, unknown> = {
    DOMParser: dom.window.DOMParser,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement,
    CSS: { escape: (value: string) => value.replace(/([^\w-])/g, '\\$1') },
  }
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    document: dom.window.document,
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

function testSvgNodeAnnotationAnimationAndReflow() {
  const env = createDomEnv(
    '<style>'
    + '.presentation-animation-target--entrance{animation-duration:320ms}'
    + '.presentation-animation-target--emphasis{animation-duration:240ms}'
    + '</style><main></main>',
  )
  try {
    const slideElement = env.document.querySelector('main') as HTMLElement
    const SVG_NS = 'http://www.w3.org/2000/svg'
    const bgSvg = env.document.createElementNS(SVG_NS, 'svg')
    bgSvg.setAttribute('data-pptx-background-gradient', 'true')
    const titleDiv = env.document.createElement('div')
    const connectorSvg = env.document.createElementNS(SVG_NS, 'svg')
    connectorSvg.appendChild(env.document.createElementNS(SVG_NS, 'line'))
    const customElement = env.document.createElementNS('urn:example:custom', 'custom-node')
    slideElement.append(bgSvg, titleDiv, connectorSvg, customElement)

    let reflowCalls = 0
    const origGetRect = connectorSvg.getBoundingClientRect.bind(connectorSvg)
    connectorSvg.getBoundingClientRect = () => { reflowCalls += 1; return origGetRect() }

    const xml = '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="20"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="emph"><p:spTgt spid="20"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="30"/></p:cTn>'
      + '</p:sld>'
    const viewer = { presentationData: { slides: [{ nodes: [{ id: 10 }, { id: 20 }, { id: 30 }], sourceXml: xml }] } } as unknown as PptxViewer
    const runtime = preparePresentationAnimations(viewer, 0, slideElement, true, xml)
    assert.equal(bgSvg.getAttribute('data-presentation-node-id'), null)
    assert.equal(titleDiv.getAttribute('data-presentation-node-id'), '10')
    assert.equal(connectorSvg.getAttribute('data-presentation-node-id'), '20')
    assert.equal(customElement.getAttribute('data-presentation-node-id'), '30')
    assert.equal(connectorSvg.classList.contains('presentation-animation-target--pending'), true)
    assert.equal(customElement.classList.contains('presentation-animation-target--pending'), true)
    connectorSvg.style.setProperty('--presentation-object-resume-delay', '-50ms')
    assert.equal(runNextPresentationAnimation(runtime), true)
    assert.equal(reflowCalls, 1)
    assert.equal(connectorSvg.classList.contains('presentation-animation-target--entrance'), true)
    assert.equal(connectorSvg.style.getPropertyValue('--presentation-object-resume-delay'), '')
    assert.equal(runNextPresentationAnimation(runtime), true)
    assert.equal(reflowCalls, 2)
    assert.equal(connectorSvg.classList.contains('presentation-animation-target--emphasis'), true)
    assert.equal(runNextPresentationAnimation(runtime), true)
    assert.equal(customElement.classList.contains('presentation-animation-target--entrance'), true)
  } finally {
    env.cleanup()
  }
}

function testFirstActionDeterminesInitialPendingState() {
  const env = createDomEnv('<main></main>')
  try {
    const slideElement = env.document.querySelector('main') as HTMLElement
    const emphasisFirst = env.document.createElement('div')
    const entranceFirst = env.document.createElement('div')
    const exitFirst = env.document.createElement('div')
    slideElement.append(emphasisFirst, entranceFirst, exitFirst)

    const xml = '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
      + '<p:cTn nodeType="clickEffect" presetClass="emph"><p:spTgt spid="101"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="exit"><p:spTgt spid="101"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="101"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="102"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="emph"><p:spTgt spid="102"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="exit"><p:spTgt spid="103"/></p:cTn>'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="103"/></p:cTn>'
      + '</p:sld>'
    const viewer = { presentationData: { slides: [{ nodes: [{ id: 101 }, { id: 102 }, { id: 103 }], sourceXml: xml }] } } as unknown as PptxViewer
    const runtime = preparePresentationAnimations(viewer, 0, slideElement, true, xml)
    assert.equal(emphasisFirst.classList.contains('presentation-animation-target--pending'), false)
    assert.equal(entranceFirst.classList.contains('presentation-animation-target--pending'), true)
    assert.equal(exitFirst.classList.contains('presentation-animation-target--pending'), false)
    assert.equal(runNextPresentationAnimation(runtime), true)
    assert.equal(emphasisFirst.classList.contains('presentation-animation-target--emphasis'), true)
    assert.equal(runNextPresentationAnimation(runtime), true)
    assert.equal(emphasisFirst.classList.contains('presentation-animation-target--exit'), true)
    assert.equal(runNextPresentationAnimation(runtime), true)
    assert.equal(emphasisFirst.classList.contains('presentation-animation-target--entrance'), true)
  } finally {
    env.cleanup()
  }
}

function testMotionControllerPreservesSvgResumeDelay() {
  const env = createDomEnv('<style>.presentation-animation-target--entrance{animation-duration:320ms}</style><main></main>')
  try {
    const slideElement = env.document.querySelector('main') as HTMLElement
    const SVG_NS = 'http://www.w3.org/2000/svg'
    const bgSvg = env.document.createElementNS(SVG_NS, 'svg')
    bgSvg.setAttribute('data-pptx-background-gradient', 'true')
    const svg = env.document.createElementNS(SVG_NS, 'svg')
    slideElement.append(bgSvg, env.document.createElement('div'), svg)
    const xml = '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
      + '<p:cTn nodeType="clickEffect" presetClass="entr"><p:spTgt spid="20"/></p:cTn></p:sld>'
    const viewer = { presentationData: { slides: [{ nodes: [{ id: 10 }, { id: 20 }], sourceXml: xml }] } } as unknown as PptxViewer
    let now = 2000
    const controller = new PresentationMotionController(() => now)
    controller.prepare(viewer, 0, slideElement, true, xml, false)
    assert.equal(controller.advance(), true)
    now += 100
    const repaintedSvg = env.document.createElementNS(SVG_NS, 'svg')
    slideElement.replaceChildren(bgSvg, env.document.createElement('div'), repaintedSvg)
    controller.prepare(viewer, 0, slideElement, true, xml, true)
    assert.equal(repaintedSvg.classList.contains('presentation-animation-target--entrance'), true)
    assert.equal(repaintedSvg.style.getPropertyValue('--presentation-object-resume-delay'), '-100ms')
  } finally {
    env.cleanup()
  }
}

testSvgNodeAnnotationAnimationAndReflow()
testFirstActionDeterminesInitialPendingState()
testMotionControllerPreservesSvgResumeDelay()
console.log('Presentation animation SVG support and entrance order regressions passed')
