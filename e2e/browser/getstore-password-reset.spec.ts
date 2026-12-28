// Forgotten password: from the login page to a new password. The app under test has no platform email, so the link comes from
// the database; apps/admin-ui/tests/password-reset.test.ts checks the email itself.
import { and, eq, like } from 'drizzle-orm'
import { verification } from '@shopnex/auth/schema'
import { db } from '@shopnex/db'
import { expect, test, type Page } from './test'
import { APP_URL, Fixtures, PASSWORD, authCall, requireApp } from '../lib'

const NEW_PASSWORD = `${PASSWORD}-new`
const ANSWER = 'If an account uses this address, we sent a link'
const DEAD_LINK = 'This link does not work any more'
// A new address each time: one address gets 3 requests an hour
const nobody = () => `nobody-${Date.now()}@e2e.test`
const fx = new Fixtures()

test.beforeAll(async () => {
  await requireApp()
  await fx.init()
})

test.afterAll(async () => {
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

const PREFIX = 'reset-password:'
async function linkFor(userId: string) {
  let token: string | undefined
  // Made after the page has answered
  await expect(async () => {
    const [row] = await db
      .select()
      .from(verification)
      .where(and(eq(verification.value, userId), like(verification.identifier, `${PREFIX}%`)))
    token = row?.identifier.slice(PREFIX.length)
    expect(token).toBeTruthy()
  }).toPass()
  return `${APP_URL}/admin/reset-password#token=${token}`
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
  const link = await linkFor(staff.id)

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
  await askForLink(page, nobody())
})

test('a new link opened in a tab that shows a dead one works', async ({ page }) => {
  const staff = await fx.account('member')
  await askForLink(page, staff.email)
  const link = await linkFor(staff.id)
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
  const link = await linkFor(staff.id)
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
