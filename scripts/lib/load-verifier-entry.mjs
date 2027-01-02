import { join } from 'node:path'
import { build } from 'esbuild'

// npm may replace bin/esbuild with a native ELF/PE. Use its JS API instead
// of asking Node to interpret the executable. No temporary module survives.
export async function loadVerifierEntry(source, root) {
  const result = await build({
    stdin: { contents: source, resolveDir: root, sourcefile: 'verifier-entry.ts', loader: 'ts' },
    tsconfig: join(root, 'tsconfig.web.json'),
    platform: 'node', format: 'esm', bundle: true, write: false,
  })
  const bytes = result.outputFiles[0].contents
  return import('data:text/javascript;base64,' + Buffer.from(bytes).toString('base64'))
}
