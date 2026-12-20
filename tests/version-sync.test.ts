import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))

test('package.json 与 package-lock.json 版本号一致', () => {
  assert.equal(pkg.version, lock.version)
  assert.equal(pkg.version, lock.packages[''].version)
})
