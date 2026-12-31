// Register the loader in this process, without spawning the watch CLI's IPC server.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL('../../tsconfig.web.json', import.meta.url))
await import('tsx')

// Vite handles side-effect CSS imports in browser builds; Node structural tests
// importing React editor modules (e.g. TextEditor.tsx -> notepad-editor.css)
// treat .css files as empty side-effect modules.
const require = createRequire(import.meta.url)
const Module = require('node:module')
if (!Module._extensions['.css']) {
  Module._extensions['.css'] = (mod) => {
    mod.exports = {}
  }
}
