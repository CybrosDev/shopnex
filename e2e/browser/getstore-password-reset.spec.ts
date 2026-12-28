// Forgotten password: from the login page to an emailed link to a new password.
import { eq } from 'drizzle-orm'
import { db } from '@shopnex/db'
import { emailSettings } from '@shopnex/email/schema'
import { expect, test, type Page } from './test'
import { Fixtures, PASSWORD, SHOP, authCall, requireApp } from '../lib'
import { smtpSink } from '../smtp-sink'

const NEW_PASSWORD = `${PASSWORD}-new`
const ANSWER = 'If an account uses this address, we sent a link'
const DEAD_LINK = 'This link does not work any more'
// A new address each time: one address gets 3 requests an hour
const nobody = () => `nobody-${Date.now()}@e2e.test`
const fx = new Fixtures()
const sink = smtpSink()
let previous: typeof emailSettings.$inferSelect | undefined

test.beforeAll(async () => {
  await requireApp()
  await fx.init()
  const port = await sink.start()
  ;[previous] = await db.select().from(emailSettings).where(eq(emailSettings.shopId, SHOP))
  await db.delete(emailSettings).where(eq(emailSettings.shopId, SHOP))
  await db.insert(emailSettings).values({
    shopId: SHOP,
    active: true,
    config: { preset: 'other', host: '127.0.0.1', port, username: '', fromName: 'Demo', fromEmail: 'hi@e2e.test' },
  })
})

test.afterAll(async () => {
  await db.delete(emailSettings).where(eq(emailSettings.shopId, SHOP))
  if (previous) await db.insert(emailSettings).values(previous)
  await sink.stop()
  await fx.cleanup()
})

async function askForLink(page: Page, email: string) {
  await page.goto('/admin/login')
  await page.getByRole('link', { name: 'Forgot password?' }).click()
  // Not the address bar: it changes while the login page, which has an Email field too, is still on screen
  await expect(page.getByText('Forgot your password?')).toBeVisible()
  await page.getByLabel('Email').fill(email)
  await page.getByRole('button', { name: 'Send link' }).click()
  await expect(page.getByText(ANSWER)).toBeVisible()
}

async function linkFor(email: string) {
  let link: string | undefined
  await expect(() => {
    // Undoes quoted-printable, which wraps long lines and writes = as =3D
    const mail = sink.messages.filter((m) => m.includes(`To: ${email}`)).at(-1) ?? ''
    link = /http\S+\/admin\/reset-password#token=[\w-]+/.exec(mail.replaceAll('=\r\n', '').replaceAll('=3D', '='))?.[0]
    expect(link).toBeTruthy()
  }).toPass()
  return link!
}

async function setPassword(page: Page, password: string, confirm = password) {
  await page.getByLabel('New password', { exact: true }).fill(password)
  await page.getByLabel('Confirm new password').fill(confirm)
  await page.getByRole('button', { name: 'Set password' }).click()
}

const signIn = async (email: string, password: string) => (await authCall('/sign-in/email', { email, password })).status

test('a staff member resets a forgotten password, and the link works once', async ({ page }) => {
  const staff = await fx.account('member')
  await askForLink(page, staff.email)
  const link = await linkFor(staff.email)

  await page.goto(link)
  await expect(page.getByLabel('New password', { exact: true })).toBeVisible()
  await expect(page).not.toHaveURL(/token/)
  await setPassword(page, NEW_PASSWORD, 'something else')
  await expect(page.getByText('The passwords do not match')).toBeVisible()
  await setPassword(page, NEW_PASSWORD)
  await page.waitForURL('**/admin/login')
  await expect(page.getByText('Password changed. Sign in with your new password.')).toBeVisible()
  expect(await signIn(staff.email, PASSWORD)).toBe(401)
  expect(await signIn(staff.email, NEW_PASSWORD)).toBe(200)

  await page.goto(link)
  await setPassword(page, `${NEW_PASSWORD}-again`)
  await expect(page.getByText(DEAD_LINK)).toBeVisible()
  await page.getByRole('link', { name: 'Get a new link' }).click()
  await page.waitForURL('**/admin/forgot-password')
})

test('an address typed while the page is still loading is not lost', async ({ page }) => {
  await page.route(/\.js(\?|$)/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    await route.continue()
  })
  await page.goto('/admin/forgot-password', { waitUntil: 'commit' })
  await page.getByLabel('Email').fill(nobody())
  await page.getByRole('button', { name: 'Send link' }).click()
  await expect(page.getByText(ANSWER)).toBeVisible()
})

test('an unknown address gets the same answer', async ({ page }) => {
  const before = sink.messages.length
  await askForLink(page, nobody())
  await page.waitForTimeout(500)
  expect(sink.messages.length).toBe(before)
})

test('a new link opened in a tab that shows a dead one works', async ({ page }) => {
  const staff = await fx.account('member')
  await askForLink(page, staff.email)
  const link = await linkFor(staff.email)
  await page.goto('/admin/reset-password')
  await expect(page.getByText(DEAD_LINK)).toBeVisible()
  // Only what is after # changes, so the page does not load again
  await page.goto(link)
  await expect(page.getByLabel('New password', { exact: true })).toBeVisible()
  await expect(page).not.toHaveURL(/token/)
  // A reload loses the token, but the link still works
  await page.reload()
  await expect(page.getByText('open the link in your email again')).toBeVisible()
  await page.goto(link)
  await setPassword(page, NEW_PASSWORD)
  await page.waitForURL('**/admin/login')
})

test('the page without a link says what to do', async ({ page }) => {
  await page.goto('/admin/reset-password')
  await expect(page.getByText(DEAD_LINK)).toBeVisible()
  await expect(page.getByRole('link', { name: 'Get a new link' })).toBeVisible()
})

test('someone signed in can use the link, and is signed out by it', async ({ page }) => {
  const staff = await fx.account('member')
  await askForLink(page, staff.email)
  const link = await linkFor(staff.email)
  await page.getByRole('link', { name: 'Back to login' }).click()
  await page.getByLabel('Email').fill(staff.email)
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Login', exact: true }).click()
  await page.waitForURL(/\/admin(\/)?$/)

  await page.goto(link)
  await setPassword(page, NEW_PASSWORD)
  await page.waitForURL('**/admin/login')
  await page.reload()
  await expect(page.getByRole('button', { name: 'Login', exact: true })).toBeVisible()
})
