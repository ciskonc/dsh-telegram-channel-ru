import assert from 'node:assert/strict'
import test from 'node:test'
import { isAuthorized } from '../src/auth.ts'

test('empty allowlist rejects even with userId', () => {
  assert.equal(isAuthorized({ allowAllUsers: false, allowedUserIds: [], userId: 1 }), false)
})

// M10：userId 必须先通过有效性检查（正有限数）——匿名消息（无 from / 非法 id）
// 即使在 allowAllUsers 下也一律拒绝；有效性检查先于 allowAllUsers 判断。
test('allowAllUsers still rejects a missing userId', () => {
  assert.equal(isAuthorized({ allowAllUsers: true, allowedUserIds: [], userId: undefined }), false)
})

test('allowAllUsers rejects a non-finite or non-positive userId', () => {
  assert.equal(isAuthorized({ allowAllUsers: true, allowedUserIds: [], userId: 0 }), false)
  assert.equal(isAuthorized({ allowAllUsers: true, allowedUserIds: [], userId: -5 }), false)
  assert.equal(isAuthorized({ allowAllUsers: true, allowedUserIds: [], userId: NaN }), false)
  assert.equal(isAuthorized({ allowAllUsers: true, allowedUserIds: [], userId: Infinity }), false)
})

test('a non-positive userId is refused even when it is listed in the allowlist', () => {
  assert.equal(isAuthorized({ allowAllUsers: false, allowedUserIds: [0], userId: 0 }), false)
  assert.equal(isAuthorized({ allowAllUsers: false, allowedUserIds: [-1], userId: -1 }), false)
})

test('allowlist match', () => {
  assert.equal(isAuthorized({ allowAllUsers: false, allowedUserIds: [42], userId: 42 }), true)
  assert.equal(isAuthorized({ allowAllUsers: false, allowedUserIds: [42], userId: 7 }), false)
})

test('allowAllUsers accepts a valid positive userId', () => {
  assert.equal(isAuthorized({ allowAllUsers: true, allowedUserIds: [], userId: 42 }), true)
})
