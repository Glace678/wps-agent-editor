import type { Sheet } from '@fortune-sheet/core'

export type SheetLinks = NonNullable<Sheet['hyperlink']>

const MAILTO_PREFIX = /^mailto:/i
const UNSAFE_MAILTO_CHARS = /[\u0000-\u001f\u007f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i
const EMAIL_ADDRESS = /^[A-Z0-9.!#$%&'*+=^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/i
const MAILTO_QUERY_KEY = /^[A-Za-z0-9._-]+$/

function isWebHyperlink(address: string): boolean {
  if (!/^https?:\/\//i.test(address)) return false
  try {
    const url = new URL(address)
    return !url.username && !url.password
  } catch {
    return false
  }
}

function isMailtoHyperlink(address: string): boolean {
  if (!MAILTO_PREFIX.test(address) || UNSAFE_MAILTO_CHARS.test(address)) return false
  const rest = address.slice('mailto:'.length)
  const queryIndex = rest.indexOf('?')
  const recipientsRaw = queryIndex === -1 ? rest : rest.slice(0, queryIndex)
  if (!recipientsRaw.trim()) return false

  const recipients = recipientsRaw.split(',')
  for (const rawRecipient of recipients) {
    const recipient = rawRecipient.trim()
    if (!EMAIL_ADDRESS.test(recipient)) return false
  }

  if (queryIndex !== -1) {
    const queryRaw = rest.slice(queryIndex + 1)
    if (!queryRaw) return false
    for (const param of queryRaw.split('&')) {
      if (!param) return false
      const eqIndex = param.indexOf('=')
      const key = eqIndex === -1 ? param : param.slice(0, eqIndex)
      if (!MAILTO_QUERY_KEY.test(key)) return false
    }
  }

  try {
    const url = new URL(address)
    return url.protocol === 'mailto:'
  } catch {
    return false
  }
}

function isCellHyperlink(address: string): boolean {
  return /^(?:(?:'(?:(?!').|'')+'|[^!#\[\]]+)!)?\$?[A-Z]{1,3}\$?[1-9]\d{0,6}(?::\$?[A-Z]{1,3}\$?[1-9]\d{0,6})?$/i.test(address)
}

export function importHyperlink(linkAddress: string): SheetLinks[string] | undefined {
  if (linkAddress.startsWith('#') && isCellHyperlink(linkAddress.slice(1))) {
    return { linkType: 'cellrange', linkAddress: linkAddress.slice(1) }
  }
  if (isWebHyperlink(linkAddress) || isMailtoHyperlink(linkAddress)) {
    return { linkType: 'webpage', linkAddress }
  }
  return undefined
}

export function exportHyperlink(link: SheetLinks[string], sheetName: string): string | undefined {
  if (link.linkType === 'webpage' && (isWebHyperlink(link.linkAddress) || isMailtoHyperlink(link.linkAddress))) {
    return link.linkAddress
  }
  if (link.linkType === 'sheet') return "#'" + link.linkAddress.replaceAll("'", "''") + "'!A1"
  if (link.linkType === 'cellrange' && isCellHyperlink(link.linkAddress)) {
    const target = link.linkAddress.includes('!')
      ? link.linkAddress : "'" + sheetName.replaceAll("'", "''") + "'!" + link.linkAddress
    return '#' + target
  }
  return undefined
}
