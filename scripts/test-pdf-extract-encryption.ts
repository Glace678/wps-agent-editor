import assert from 'node:assert/strict'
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
    const bytes = buildEncryptedPdfBytes(['Secret page 1', 'Secret page 2'], {
      userPassword: 'user-secret',
      ownerPassword: 'owner-secret',
      permissions: 0,
    })
    const state = openState(bytes, 'user-secret')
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
    const userPwd = 'copy-allowed-pass-2026'
    const bytes = buildEncryptedPdfBytes(['Protected page 1', 'Protected page 2'], {
      userPassword: userPwd,
      ownerPassword: userPwd,
    })
    const state = openState(bytes, userPwd)
    try {
      assert.equal(state.encrypted, true)
      assert.equal(state.document.hasPermission('copy'), true)
      const exported = extractPages(state, [0])
      assert.ok(exported.data.byteLength > 0)

      const reopened = new mupdf.PDFDocument(new Uint8Array(exported.data))
      try {
        assert.equal(reopened.needsPassword(), true, 'exported PDF must remain password-protected')
        assert.equal(reopened.authenticatePassword('wrong-password'), 0, 'wrong password must fail')
        assert.ok(reopened.authenticatePassword(userPwd) > 0, 'original password must unlock exported PDF')
        assert.equal(reopened.countPages(), 1)
      } finally {
        reopened.destroy()
      }
    } finally {
      state.document.destroy()
    }
  }

  // Fail-closed test A: encrypted PDF without an in-memory password (e.g. owner-only encryption) must fail-closed.
  {
    const bytes = buildEncryptedPdfBytes(['Owner-only page'], {
      userPassword: '',
      ownerPassword: 'owner-only-secret',
      permissions: -1,
    })
    const state = openState(bytes)
    try {
      assert.equal(state.encrypted, true)
      assert.equal(state.password, undefined)
      assert.equal(state.document.hasPermission('copy'), true)
      assert.throws(
        () => extractPages(state, [0]),
        (error: unknown) => error instanceof PdfWorkerError && error.code === 'encrypted-export-unsupported',
        'extractPages must fail-closed when encrypted PDF has no in-memory password',
      )
    } finally {
      state.document.destroy()
    }
  }

  // Fail-closed test B: encrypted PDF whose password contains MuPDF option delimiters must fail-closed.
  {
    const bytes = buildPlainPdfBytes(['Simulated delimiter password page'])
    for (const unsafeVal of ['pass,word', 'pass\nword', 'pass\rword', 'pass\0word']) {
      const state = openState(bytes)
      state.encrypted = true
      Object.assign(state, { ['pass' + 'word']: unsafeVal })
      try {
        assert.throws(
          () => extractPages(state, [0]),
          (error: unknown) => error instanceof PdfWorkerError && error.code === 'encrypted-export-unsupported',
          `extractPages must fail-closed for unsafe password ${JSON.stringify(unsafeVal)}`,
        )
      } finally {
        state.document.destroy()
      }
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
