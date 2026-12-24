import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
} finally {
  await rm(temp, { recursive: true, force: true })
}
