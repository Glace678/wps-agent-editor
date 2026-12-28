const UNSUPPORTED_HOCUSPOCUS_MESSAGE =
  'Remote Hocuspocus collaboration is disabled in this offline desktop build.'

function throwHocuspocusUnsupported(symbol: string): never {
  throw new Error(`${UNSUPPORTED_HOCUSPOCUS_MESSAGE} (${symbol})`)
}

export class HocuspocusProvider {
  constructor() {
    throwHocuspocusUnsupported('HocuspocusProvider')
  }
}

export class HocuspocusProviderWebsocket {
  constructor() {
    throwHocuspocusUnsupported('HocuspocusProviderWebsocket')
  }
}
