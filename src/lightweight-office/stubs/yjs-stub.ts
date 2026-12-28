const UNSUPPORTED_YJS_MESSAGE =
  'Remote Yjs collaboration is disabled in this offline desktop build.'

function throwYjsUnsupported(symbol: string): never {
  throw new Error(`${UNSUPPORTED_YJS_MESSAGE} (${symbol})`)
}

export class Doc {
  constructor() {
    throwYjsUnsupported('Doc')
  }
}

export class Map {
  constructor() {
    throwYjsUnsupported('Map')
  }
}

export class Array {
  constructor() {
    throwYjsUnsupported('Array')
  }
}

export class Text {
  constructor() {
    throwYjsUnsupported('Text')
  }
}

export class XmlElement {
  constructor() {
    throwYjsUnsupported('XmlElement')
  }
}

export class XmlText {
  constructor() {
    throwYjsUnsupported('XmlText')
  }
}

export class XmlFragment {
  constructor() {
    throwYjsUnsupported('XmlFragment')
  }
}

export class UndoManager {
  constructor() {
    throwYjsUnsupported('UndoManager')
  }
}

export class ContentType {
  constructor() {
    throwYjsUnsupported('ContentType')
  }
}

export class ContentString {
  constructor() {
    throwYjsUnsupported('ContentString')
  }
}

export class ContentFormat {
  constructor() {
    throwYjsUnsupported('ContentFormat')
  }
}

export class Item {
  constructor() {
    throwYjsUnsupported('Item')
  }
}

export class Snapshot {
  constructor() {
    throwYjsUnsupported('Snapshot')
  }
}

export class RelativePosition {
  constructor() {
    throwYjsUnsupported('RelativePosition')
  }
}

export function encodeStateAsUpdate(): never {
  throwYjsUnsupported('encodeStateAsUpdate')
}

export function encodeStateVector(): never {
  throwYjsUnsupported('encodeStateVector')
}

export function applyUpdate(): never {
  throwYjsUnsupported('applyUpdate')
}

export function applyUpdateV2(): never {
  throwYjsUnsupported('applyUpdateV2')
}

export function snapshot(): never {
  throwYjsUnsupported('snapshot')
}

export function createSnapshot(): never {
  throwYjsUnsupported('createSnapshot')
}

export function createDeleteSet(): never {
  throwYjsUnsupported('createDeleteSet')
}

export function findIndexSS(): never {
  throwYjsUnsupported('findIndexSS')
}

export function iterateDeletedStructs(): never {
  throwYjsUnsupported('iterateDeletedStructs')
}

export function typeListToArraySnapshot(): never {
  throwYjsUnsupported('typeListToArraySnapshot')
}

export function createRelativePositionFromTypeIndex(): never {
  throwYjsUnsupported('createRelativePositionFromTypeIndex')
}

export function findRootTypeKey(): never {
  throwYjsUnsupported('findRootTypeKey')
}

export function createID(): never {
  throwYjsUnsupported('createID')
}

export function createAbsolutePositionFromRelativePosition(): never {
  throwYjsUnsupported('createAbsolutePositionFromRelativePosition')
}

export function isParentOf(): never {
  throwYjsUnsupported('isParentOf')
}

export function isDeleted(): never {
  throwYjsUnsupported('isDeleted')
}

export function createRelativePositionFromJSON(): never {
  throwYjsUnsupported('createRelativePositionFromJSON')
}

export function compareRelativePositions(): never {
  throwYjsUnsupported('compareRelativePositions')
}
