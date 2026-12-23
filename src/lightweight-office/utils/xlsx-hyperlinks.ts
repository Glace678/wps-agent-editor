import type { Sheet } from '@fortune-sheet/core'

export type SheetLinks = NonNullable<Sheet['hyperlink']>

function isWebHyperlink(address: string): boolean {
  if (!/^https?:\/\//i.test(address)) return false
  try {
    const url = new URL(address)
    return !url.username && !url.password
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
  if (isWebHyperlink(linkAddress)) {
    return { linkType: 'webpage', linkAddress }
  }
  return undefined
}

export function exportHyperlink(link: SheetLinks[string], sheetName: string): string | undefined {
  if (link.linkType === 'webpage' && isWebHyperlink(link.linkAddress)) return link.linkAddress
  if (link.linkType === 'sheet') return "#'" + link.linkAddress.replaceAll("'", "''") + "'!A1"
  if (link.linkType === 'cellrange' && isCellHyperlink(link.linkAddress)) {
    const target = link.linkAddress.includes('!')
      ? link.linkAddress : "'" + sheetName.replaceAll("'", "''") + "'!" + link.linkAddress
    return '#' + target
  }
  return undefined
}
