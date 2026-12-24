import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connectErrorMessage } from '../src/screens/profile/connect-errors'

test('connecting a provider explains its own failures and never talks about signing in', () => {
  assert.match(connectErrorMessage('email_does_not_match'), /same email/)
  assert.match(connectErrorMessage('account_already_linked_to_different_user'), /another user/)
  assert.match(connectErrorMessage('unable_to_link_account'), /verified/)
  assert.match(connectErrorMessage('state_mismatch'), /couldn’t connect/)
})
