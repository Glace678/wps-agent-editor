import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

// Prove membership in the actual parent graph of this checkout, including both
// parents of a PR merge. An object existing elsewhere in the clone is not proof.
// Stream hashes, rather than retaining the repository's complete history.
export async function verifyBundleProvenance(cwd, recordedSha, recordedDate) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const head = git('rev-parse', '--verify', 'HEAD^{commit}')
  const [baseline, date] = git('show', '-s', '--no-show-signature', '--format=%H%x09%cI', recordedSha + '^{commit}').split('\t')
  if (date?.slice(0, 10) !== recordedDate) {
    throw new Error('baseline.recordedAt (' + recordedDate + ') does not match the commit date of '
      + baseline + ' (' + date?.slice(0, 10) + ')')
  }

  const walk = spawn('git', ['-c', 'core.commitGraph=false', 'rev-list', head], {
    cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let diagnostic = ''
  walk.stderr.on('data', (chunk) => { diagnostic = (diagnostic + chunk.toString()).slice(-1200) })
  const finished = new Promise((resolve) => {
    walk.once('error', (error) => resolve({ error: error.message }))
    walk.once('close', (code, signal) => resolve({ code, signal }))
  })
  let reachable = false
  for await (const parent of createInterface({ input: walk.stdout, crlfDelay: Infinity })) {
    if (parent === baseline) reachable = true
  }
  const result = await finished
  if (result.code !== 0) {
    throw new Error('Cannot verify checkout ancestry at ' + head + ': '
      + (result.error || diagnostic.trim() || result.signal || ('git exit ' + result.code)))
  }
  if (!reachable) {
    const shallow = git('rev-parse', '--is-shallow-repository')
    throw new Error('baseline commit ' + baseline + ' is not an ancestor of HEAD '
      + head + ' (shallow: ' + shallow + ')')
  }
}
