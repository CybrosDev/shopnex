// Two-factor login: a staff member turns it on in My profile, then logs in with codes. The rules behind it (locking, trust,
// password reset) are in modules/auth/tests/getstore-two-factor.test.ts.
import { createHmac } from 'node:crypto'
import type { Browser } from '@playwright/test'
import { expect, test, type Page } from './test'
import { Fixtures, PASSWORD, requireApp } from '../lib'

const fx = new Fixtures()

test.beforeAll(async () => {
  await requireApp()
  await fx.init()
})

test.afterAll(async () => {
  await fx.cleanup()
})

/** What an authenticator app shows for this key (RFC 6238) */
function codeFor(key: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits = [...key.replaceAll('=', '')].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('')
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const secret = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)))
  const hash = createHmac('sha1', secret).update(counter).digest()
  return String((hash.readUInt32BE(hash.at(-1)! & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

async function enterPassword(page: Page, email: string, path = '/admin/login') {
  await page.goto(path)
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Login', exact: true }).click()
}

async function enterCode(page: Page, code: string, label = 'Code') {
  await page.getByLabel(label, { exact: true }).fill(code)
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
}

const ADMIN = /\/admin(\/)?$/

/** Someone signed in on `page` who has just turned two-factor login on */
async function turnedOn(page: Page) {
  const staff = await fx.account('member')
  await enterPassword(page, staff.email)
  await page.waitForURL(ADMIN)
  await page.goto('/admin/profile')
  await page.getByRole('button', { name: 'Turn on' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Your password').fill('not the password')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByText('That is not your password')).toBeVisible()
  await dialog.getByLabel('Your password').fill(PASSWORD)
  await dialog.getByRole('button', { name: 'Continue' }).click()

  await expect(dialog.getByRole('img', { name: 'QR code' })).toBeVisible()
  const key = await dialog.locator('code').innerText()
  await dialog.getByLabel('Code', { exact: true }).fill('12')
  await dialog.getByRole('button', { name: 'Turn on' }).click()
  await expect(dialog.getByText('Enter the 6 digits your app shows')).toBeVisible()
  await dialog.getByLabel('Code', { exact: true }).fill(codeFor(key))
  await dialog.getByRole('button', { name: 'Turn on' }).click()

  const codes = dialog.getByRole('list', { name: 'Backup codes' }).getByRole('listitem')
  await expect(codes).toHaveCount(10)
  // They are shown once: only the button closes this
  await page.keyboard.press('Escape')
  await expect(codes).toHaveCount(10)
  const backupCodes = await codes.allInnerTexts()
  await dialog.getByRole('button', { name: 'I saved them' }).click()
  await expect(page.getByText('Two-factor login turned on')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Turn off' })).toBeVisible()
  return { ...staff, key, backupCodes }
}

const elsewhere = async (browser: Browser) => (await browser.newContext()).newPage()

test('turning it on, then logging in with a code goes to the page they wanted', async ({ page, browser }) => {
  const staff = await turnedOn(page)
  const other = await elsewhere(browser)
  await enterPassword(other, staff.email, '/admin/login?next=%2Fadmin%2Fproducts')
  await other.waitForURL('**/admin/two-factor**')
  // The password alone opens nothing
  await other.goto('/admin/products')
  await other.waitForURL('**/admin/login**')
  await enterPassword(other, staff.email, '/admin/login?next=%2Fadmin%2Fproducts')
  await enterCode(other, codeFor(staff.key) === '000000' ? '111111' : '000000')
  await expect(other.getByText('That code is not right')).toBeVisible()
  await enterCode(other, codeFor(staff.key).replace(/(...)/, '$1 '))
  await other.waitForURL('**/admin/products')
  await other.context().close()
})

test('a backup code, and a trusted device that is not asked again', async ({ page, browser }) => {
  const staff = await turnedOn(page)
  const other = await elsewhere(browser)
  await enterPassword(other, staff.email)
  await other.getByRole('button', { name: 'Use a backup code' }).click()
  await other.getByLabel('Trust this device for 30 days').check()
  await enterCode(other, staff.backupCodes[0]!, 'Backup code')
  await other.waitForURL(ADMIN)

  await other.getByRole('button', { name: 'E2E staff' }).click()
  await other.getByRole('menuitem', { name: /(sign|log) out/i }).click()
  await other.waitForURL('**/admin/login')
  await enterPassword(other, staff.email)
  await other.waitForURL(ADMIN)
  await other.context().close()
})

test('new backup codes replace the old ones, and turning it off ends the codes', async ({ page, browser }) => {
  const staff = await turnedOn(page)
  const dialog = page.getByRole('dialog')
  await page.getByRole('button', { name: 'Get new backup codes' }).click()
  await dialog.getByLabel('Your password').fill(PASSWORD)
  await dialog.getByRole('button', { name: 'Get new codes' }).click()
  await expect(dialog.getByRole('listitem')).toHaveCount(10)
  const [fresh] = await dialog.getByRole('listitem').allInnerTexts()
  expect(staff.backupCodes).not.toContain(fresh)
  await dialog.getByRole('button', { name: 'I saved them' }).click()

  const other = await elsewhere(browser)
  await enterPassword(other, staff.email)
  await other.getByRole('button', { name: 'Use a backup code' }).click()
  await enterCode(other, staff.backupCodes[0]!, 'Backup code')
  await expect(other.getByText('That backup code is not right')).toBeVisible()
  await enterCode(other, fresh!, 'Backup code')
  await other.waitForURL(ADMIN)
  await other.context().close()

  await page.getByRole('button', { name: 'Turn off' }).click()
  await dialog.getByLabel('Your password').fill(PASSWORD)
  await dialog.getByRole('button', { name: 'Turn off' }).click()
  await expect(page.getByText('Two-factor login turned off')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Turn on' })).toBeVisible()
  const last = await elsewhere(browser)
  await enterPassword(last, staff.email)
  await last.waitForURL(ADMIN)
  await last.context().close()
})

test('the code page without a login, or after it ran out, says to log in again', async ({ page }) => {
  await page.goto('/admin/two-factor')
  await enterCode(page, '123456')
  await expect(page.getByText('Log in again')).toBeVisible()
  await page.getByRole('link', { name: 'Back to login' }).click()
  await page.waitForURL('**/admin/login')
})

test('someone who signs in with Google only is told where to turn it on', async ({ page }) => {
  const staff = await fx.account('member')
  await enterPassword(page, staff.email)
  await page.waitForURL(ADMIN)
  await page.route('**/api/auth/list-accounts', (route) =>
    route.fulfill({ json: [{ id: '1', providerId: 'google', accountId: '1', scopes: [] }] }),
  )
  await page.goto('/admin/profile')
  await expect(page.getByText('You sign in without a password')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Turn on' })).toHaveCount(0)
})
