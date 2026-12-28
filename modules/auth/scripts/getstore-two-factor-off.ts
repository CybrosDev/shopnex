// Turn off two-factor login for someone who lost their phone and their backup codes. Make sure it is really them first.
//   pnpm --filter @shopnex/auth two-factor-off --email you@example.com
import { parseArgs } from 'node:util'
import { turnOffTwoFactor } from '../src/getstore/two-factor'

const { email } = parseArgs({ options: { email: { type: 'string' } } }).values
if (!email) {
  console.error('Usage: pnpm --filter @shopnex/auth two-factor-off --email you@example.com')
  process.exit(1)
}
const found = await turnOffTwoFactor(email)
console.log(found ? `Two-factor login is off for ${email}` : `Nobody has the address ${email}`)
process.exit(found ? 0 : 1)
