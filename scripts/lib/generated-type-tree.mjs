import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

// Only generated TypeScript text is comparable. Extra names, links or a changed
// index must reach the normal publication path, not the unchanged fast path.
async function generatedNames(root, prefix = '') {
  const names = []
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const name = join(prefix, entry.name)
    if (entry.isDirectory()) {
      const children = await generatedNames(root, name)
      if (!children) return null
      names.push(...children)
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      names.push(name)
    } else return null
  }
  return names.sort()
}

export async function sameGeneratedTypes(current, candidate) {
  const [oldNames, newNames] = await Promise.all([generatedNames(current), generatedNames(candidate)])
  if (!oldNames || !newNames || oldNames.length !== newNames.length) return false
  for (let i = 0; i < newNames.length; i++) {
    const name = newNames[i]
    if (name !== oldNames[i]) return false
    const [oldText, newText] = await Promise.all([current, candidate].map(root => readFile(join(root, name), 'utf8')))
    if (oldText.replaceAll('\r\n', '\n') !== newText.replaceAll('\r\n', '\n')) return false
  }
  return true
}
