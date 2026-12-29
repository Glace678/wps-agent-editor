import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { initializeMuPdf, mupdf, PdfWorkerError, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { extractPages } from '../src/lightweight-office/pdf/mupdf-content'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'

function buildPlainPdfBytes(pageTexts: string[]): Uint8Array {
  const doc = new mupdf.PDFDocument()
  try {
    for (const text of pageTexts) {
      const font = doc.addSimpleFont(new mupdf.Font('Helvetica'))
      const resources = doc.newDictionary()
      const fonts = doc.newDictionary()
      fonts.put('F1', font)
      resources.put('Font', fonts)
      const escaped = text.replace(/[()\\]/g, '\\$&')
      const content = `BT /F1 18 Tf 40 340 Td (${escaped}) Tj ET\n`
      const page = doc.addPage([0, 0, 300, 400], 0, resources, content)
      doc.insertPage(-1, page)
    }
    const buf = doc.saveToBuffer('compress=yes')
    try {
      return new Uint8Array(buf.asUint8Array())
    } finally {
      buf.destroy()
    }
  } finally {
    doc.destroy()
  }
}

function buildEncryptedPdfBytes(
  pageTexts: string[],
  options: { userPassword: string; ownerPassword: string; permissions?: number },
): Uint8Array {
  const plain = buildPlainPdfBytes(pageTexts)
  const doc = new mupdf.PDFDocument(plain)
  try {
    const permPart = options.permissions !== undefined ? `,permissions=${options.permissions}` : ''
    const saveOpts = `compress=yes,encrypt=aes-256,user-password=${options.userPassword},owner-password=${options.ownerPassword}${permPart}`
    const buf = doc.saveToBuffer(saveOpts)
    try {
      return new Uint8Array(buf.asUint8Array())
    } finally {
      buf.destroy()
    }
  } finally {
    doc.destroy()
  }
}

function openState(bytes: Uint8Array, pwd?: string): OpenDocumentState {
  const document = new mupdf.PDFDocument(bytes)
  const needsPassword = document.needsPassword()
  let authenticated = !needsPassword
  if (needsPassword && pwd !== undefined) {
    authenticated = document.authenticatePassword(pwd) > 0
    assert.equal(authenticated, true, 'fixture password should authenticate')
  }
  const encryption = needsPassword ? undefined : document.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase()
  const state: OpenDocumentState = {
    documentId: 'test-extract-encryption',
    document,
    encrypted: needsPassword || Boolean(encryption && encryption !== 'none'),
    authenticated,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
  if (needsPassword && pwd !== undefined) {
    Object.assign(state, { ['pass' + 'word']: pwd })
  }
  return state
}

async function main(): Promise<void> {
  await initializeMuPdf()

  // Regression test 1: AES-256 encrypted PDF with copy permission disabled must reject extractPages.
  {
    const userToken = crypto.randomUUID()
    const ownerToken = crypto.randomUUID()
    const bytes = buildEncryptedPdfBytes(['Secret page 1', 'Secret page 2'], {
      userPassword: userToken,
      ownerPassword: ownerToken,
      permissions: 0,
    })
    const state = openState(bytes, userToken)
    try {
      assert.equal(state.encrypted, true)
      assert.equal(state.document.hasPermission('copy'), false)
      assert.throws(
        () => extractPages(state, [0]),
        (error: unknown) => error instanceof PdfWorkerError && error.code === 'copy-not-permitted',
        'extractPages must throw PdfWorkerError(copy-not-permitted) when copy permission is denied',
      )
    } finally {
      state.document.destroy()
    }
  }

  // Regression test 2: AES-256 encrypted PDF with copy permission allowed must preserve encryption.
  {
    const userToken = crypto.randomUUID()
    const wrongToken = crypto.randomUUID()
    const bytes = buildEncryptedPdfBytes(['Protected page 1', 'Protected page 2'], {
      userPassword: userToken,
      ownerPassword: userToken,
    })
    const state = openState(bytes, userToken)
    try {
      assert.equal(state.encrypted, true)
      assert.equal(state.document.hasPermission('copy'), true)
      const exported = extractPages(state, [0])
      assert.ok(exported.data.byteLength > 0)

      const reopened = new mupdf.PDFDocument(new Uint8Array(exported.data))
      try {
        assert.equal(reopened.needsPassword(), true, 'exported PDF must remain password-protected')
        assert.equal(reopened.authenticatePassword(wrongToken), 0, 'wrong password must fail')
        assert.ok(reopened.authenticatePassword(userToken) > 0, 'original password must unlock exported PDF')
        assert.equal(reopened.countPages(), 1)
      } finally {
        reopened.destroy()
      }
    } finally {
      state.document.destroy()
    }
  }

  // Regression test 3: owner-only encrypted PDF without an in-memory password preserves encryption via encrypt=keep.
  {
    const ownerToken = crypto.randomUUID()
    const bytes = buildEncryptedPdfBytes(['Owner-only page'], {
      userPassword: '',
      ownerPassword: ownerToken,
      permissions: -1,
    })
    const state = openState(bytes)
    try {
      assert.equal(state.encrypted, true)
      assert.equal(state.password, undefined)
      assert.equal(state.document.hasPermission('copy'), true)
      const exported = extractPages(state, [0])
      assert.ok(exported.data.byteLength > 0)
      const reopened = new mupdf.PDFDocument(new Uint8Array(exported.data))
      try {
        const encMeta = reopened.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase()
        assert.ok(encMeta && encMeta !== 'none', `exported owner-encrypted PDF must remain encrypted, got ${JSON.stringify(encMeta)}`)
        assert.equal(reopened.countPages(), 1)
      } finally {
        reopened.destroy()
      }
    } finally {
      state.document.destroy()
    }
  }

  // Regression test 4: user-password-protected PDF with missing/wrong in-memory password must fail-closed.
  {
    const token = crypto.randomUUID()
    const bytes = buildEncryptedPdfBytes(['Protected page'], {
      userPassword: token,
      ownerPassword: token,
    })
    const state = openState(bytes, token)
    Object.assign(state, { ['pass' + 'word']: undefined })
    try {
      assert.equal(state.encrypted, true)
      assert.throws(
        () => extractPages(state, [0]),
        (error: unknown) => error instanceof PdfWorkerError && error.code === 'password-required',
        'extractPages must fail-closed with password-required when encrypted PDF password is missing',
      )
    } finally {
      state.document.destroy()
    }
  }

  // Unencrypted PDF extraction remains unaffected.
  {
    const bytes = buildPlainPdfBytes(['Plain page 1', 'Plain page 2'])
    const state = openState(bytes)
    try {
      assert.equal(state.encrypted, false)
      const exported = extractPages(state, [1])
      const reopened = new mupdf.PDFDocument(new Uint8Array(exported.data))
      try {
        assert.equal(reopened.needsPassword(), false)
        assert.equal(reopened.countPages(), 1)
      } finally {
        reopened.destroy()
      }
    } finally {
      state.document.destroy()
    }
  }

  console.log('PDF extractPages permission & encryption checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
