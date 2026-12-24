import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setPasswordInput } from '../src/screens/profile/profile.schema'

const messages = (newPassword: string, confirmPassword = newPassword) =>
  setPasswordInput.safeParse({ newPassword, confirmPassword }).error?.issues.map((issue) => issue.message)

test('a new password is refused with a readable message', () => {
  assert.ok(messages('')?.includes('Use at least 8 characters'))
  assert.ok(messages('1234567')?.includes('Use at least 8 characters'))
  assert.ok(messages('x'.repeat(129))?.includes('That password is too long'))
  assert.deepEqual(messages('12345678', 'other'), ['The passwords do not match'])
  assert.equal(messages('12345678'), undefined)
})
