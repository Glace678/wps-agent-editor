import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyBundleProvenance } from '../lib/web-bundle-provenance.mjs'

// Checkout can deliver an artificial PR merge with a shallow boundary even
// when fetch-depth is 0. Fetch only ancestors of the exact, immutable test SHA.
// No branch, credential, working file, tag or baseline is written.
export async function ensureWebBundleHistory({ cwd, expectedHead, remote, baseline }) {
  const options = { cwd, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GCM_INTERACTIVE: 'never' } }
  const git = (...args) => execFileSync('git', args, options).trim()
  const head = () => git('rev-parse', '--verify', 'HEAD^{commit}')
  if (!/^[0-9a-f]{40}$/.test(expectedHead) || head() !== expectedHead) {
    throw new Error('Refusing to hydrate a checkout other than the expected CI commit')
  }
  const wasShallow = git('rev-parse', '--is-shallow-repository') === 'true'
  if (wasShallow) {
    console.log('Hydrating missing parents for checked-out commit ' + expectedHead)
    // The configured GitHub repository is public. Keep checkout credentials
    // disabled, disable prompts and do not write FETCH_HEAD or remote refs.
    git('-c', 'credential.helper=', '-c', 'core.askPass=', 'fetch',
      '--unshallow', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
      '--', remote, expectedHead)
  }
  if (head() !== expectedHead) throw new Error('History hydration changed HEAD')
  await verifyBundleProvenance(cwd, baseline.commitSha, baseline.recordedAt)
  return { expectedHead, wasShallow, nowShallow: git('rev-parse', '--is-shallow-repository') === 'true' }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cwd = resolve(import.meta.dirname, '../..')
  const repository = process.env.GITHUB_REPOSITORY ?? ''
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error('Expected the current GitHub repository')
  const baseline = JSON.parse(await readFile(join(cwd, 'scripts', 'web-bundle-baseline.json'), 'utf8'))
  const result = await ensureWebBundleHistory({ cwd, expectedHead: process.env.GITHUB_SHA ?? '',
    remote: 'https://github.com/' + repository + '.git', baseline })
  console.log('Verified recorded bundle ancestry: ' + JSON.stringify(result))
}
