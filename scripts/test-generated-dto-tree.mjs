import assert from 'node:assert/strict'
import { copyFile, mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { sameGeneratedTypes } from './lib/generated-type-tree.mjs'

const temp = await mkdtemp(join(tmpdir(), 'wae-dto-test-'))
const old = join(temp, 'current')
const fresh = join(temp, 'candidate')
try {
  for (const root of [old, fresh]) {
    await mkdir(join(root, 'nested'), { recursive: true })
    await writeFile(join(root, 'index.ts'), "export type * from './nested/A'\n")
    await writeFile(join(root, 'nested/A.ts'), 'export type A = 1\n')
  }
  await writeFile(join(old, 'nested/A.ts'), 'export type A = 1\r\n')
  assert.equal(await sameGeneratedTypes(old, fresh), true)
  await writeFile(join(old, 'nested/A.ts'), 'export type B = 1\r\n')
  assert.equal(await sameGeneratedTypes(old, fresh), false, 'equal size is not equal source')
  await writeFile(join(old, 'nested/A.ts'), 'export type A = 1\n')
  await writeFile(join(fresh, 'index.ts'), "export type * from './nested/B'\n")
  assert.equal(await sameGeneratedTypes(old, fresh), false, 'barrel exports matter')
  await writeFile(join(fresh, 'index.ts'), "export type * from './nested/A'\n")
  await writeFile(join(fresh, 'nested/B.ts'), 'export type B = 1\n')
  assert.equal(await sameGeneratedTypes(old, fresh), false, 'new type must publish')
  await rm(join(fresh, 'nested/B.ts'))
  await writeFile(join(old, 'extra.txt'), 'not generated')
  assert.equal(await sameGeneratedTypes(old, fresh), false, 'unexpected current entry must not be treated as equal')
  // Exercise the actual CLI with registered commands and a Windows CRLF checkout.
  const sourceRoot = resolve(import.meta.dirname, '..')
  const repo = join(temp, 'contract')
  for (const file of ['scripts/generate-command-contract.mjs', 'scripts/lib/comment-utils.mjs']) {
    await mkdir(dirname(join(repo, file)), { recursive: true })
    await copyFile(join(sourceRoot, file), join(repo, file))
  }
  await mkdir(join(repo, 'src-tauri/src'), { recursive: true })
  await mkdir(join(repo, 'src/platform'), { recursive: true })
  await writeFile(join(repo, 'src-tauri/src/lib.rs'), 'fn build() { tauri::generate_handler![commands::test::hello]; }')
  await writeFile(join(repo, 'src/platform/commands.ts'), "export const commands = { test: 'hello' }")
  const entry = join(repo, 'scripts/generate-command-contract.mjs')
  const out = join(repo, 'src/platform/generated-command-names.ts')
  const run = (...args) => spawnSync(process.execPath, [entry, ...args], { cwd: repo, encoding: 'utf8' })
  assert.notEqual(run().status, 0, 'missing output is not up to date')
  assert.equal(run('--write').status, 0)
  const expected = (await readFile(out, 'utf8')).replaceAll('\n', '\r\n')
  await writeFile(out, expected)
  const stamp = new Date('2001-01-01T00:00:00Z')
  await utimes(out, stamp, stamp)
  assert.equal(run('--write').status, 0)
  assert.equal((await stat(out)).mtimeMs, stamp.getTime(), 'an unchanged manifest should not invalidate watchers')
  assert.equal(await readFile(out, 'utf8'), expected, 'unchanged CRLF bytes should be preserved')
  await writeFile(out, expected.replace("'hello'", "'stale'"))
  assert.notEqual(run().status, 0, 'semantic drift must fail')
  assert.equal(run('--write').status, 0)
  assert.equal((await readFile(out, 'utf8')).replaceAll('\r\n', '\n'), expected.replaceAll('\r\n', '\n'))
} finally {
  await rm(temp, { recursive: true, force: true })
}


const { selectSidecarTarget } = await import('./prepare-esbuild-sidecar.mjs')
const winMsvc = 'x86_64-pc-windows-msvc'
const winGnu = 'x86_64-pc-windows-gnu'
assert.equal(selectSidecarTarget(undefined, undefined, '1.92.0-' + winGnu, winMsvc), winGnu)
assert.equal(selectSidecarTarget(undefined, undefined, 'stable', winMsvc), winMsvc)
assert.equal(selectSidecarTarget(undefined, winGnu, undefined, winMsvc), winGnu)
assert.equal(selectSidecarTarget('aarch64-apple-darwin', winGnu, 'stable', winMsvc), 'aarch64-apple-darwin')
assert.equal(selectSidecarTarget(undefined, undefined, 'stable', 'aarch64-unknown-linux-gnu'), 'aarch64-unknown-linux-gnu')
