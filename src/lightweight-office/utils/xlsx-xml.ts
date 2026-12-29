export function unescapeXmlText(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(
    /&(quot|apos|lt|gt|amp|#\d+|#x[0-9a-fA-F]+);/g,
    (entity, token: string) => {
      switch (token) {
        case 'quot': return '"'
        case 'apos': return '\''
        case 'lt': return '<'
        case 'gt': return '>'
        case 'amp': return '&'
        default: {
          const codePoint = token.startsWith('#x')
            ? Number.parseInt(token.slice(2), 16)
            : Number.parseInt(token.slice(1), 10)
          return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
            ? String.fromCodePoint(codePoint)
            : entity
        }
      }
    },
  )
}

export function parseXmlAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = re.exec(attrText)) !== null) {
    attrs[match[1]] = unescapeXmlText(match[2] ?? match[3] ?? '')
  }
  return attrs
}

export function normalizeWorkbookRelTarget(target: string): string {
  const cleaned = target.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '')
  return cleaned.startsWith('xl/') ? cleaned : `xl/${cleaned}`
}
