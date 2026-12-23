// Register the loader in this process, without spawning the watch CLI's IPC server.
import { fileURLToPath } from 'node:url'

process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL('../../tsconfig.web.json', import.meta.url))
await import('tsx')
