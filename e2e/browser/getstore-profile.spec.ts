// My profile: a staff member changes their own name and password.
import { eq } from 'drizzle-orm'
import { account, session } from '@shopnex/auth/schema'
import { db } from '@shopnex/db'
import { expect, test, type Page } from './test'
import { Fixtures, PASSWORD, SHOP, authCall, call, requireApp } from '../lib'

const NEW_PASSWORD = `${PASSWORD}-new`
const fx = new Fixtures()
let staff: Awaited<ReturnType<Fixtures['account']>>

test.beforeAll(async () => {
  await requireApp()
  await fx.init()
  staff = await fx.account('member')
})

test.afterAll(async () => {
  await fx.cleanup()
})

async function signIn(page: Page, email: string) {
  await page.goto('/admin/login')
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Login', exact: true }).click()
  await page.waitForURL(/\/admin(\/)?$/)
}

async function openProfile(page: Page, name: string) {
  await page.getByRole('button', { name }).click()
  await page.getByRole('menuitem', { name: 'My profile' }).click()
  await page.waitForURL('**/admin/profile')
}

async function fillPasswords(page: Page, current: string, next: string, confirm = next) {
  await page.getByLabel('Current password').fill(current)
  await page.getByLabel('New password', { exact: true }).fill(next)
  await page.getByLabel('Confirm new password').fill(confirm)
  await page.getByRole('button', { name: 'Change password' }).click()
}

test('a staff member changes their name and password', async ({ page }) => {
  await signIn(page, staff.email)
  await openProfile(page, 'E2E staff')
  await db.update(session).set({ activeOrganizationId: SHOP }).where(eq(session.userId, staff.id))

  await fillPasswords(page, PASSWORD, NEW_PASSWORD, 'something else')
  await expect(page.getByText('The passwords do not match')).toBeVisible()
  await fillPasswords(page, 'not the password', NEW_PASSWORD)
  await expect(page.getByText('That is not your current password')).toBeVisible()

  await fillPasswords(page, PASSWORD, NEW_PASSWORD)
  await expect(page.getByText('Password changed')).toBeVisible()
  // The session from sign-up was another device; this one stays signed in
  expect((await call('GET', '/admin/orders', undefined, staff.headers)).status).toBe(401)
  // Still in the shop they had open, not back in their first one
  const sessions = await db.select().from(session).where(eq(session.userId, staff.id))
  expect(sessions.map((s) => s.activeOrganizationId)).toEqual([SHOP])
  expect((await authCall('/sign-in/email', { email: staff.email, password: PASSWORD })).status).toBe(401)
  expect((await authCall('/sign-in/email', { email: staff.email, password: NEW_PASSWORD })).status).toBe(200)

  await page.getByLabel('Name', { exact: true }).fill('Renamed Staff')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('button', { name: 'Renamed Staff' })).toBeVisible()
  await page.reload()
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Renamed Staff')
})

test('someone who signed up with Google sets a password, then signs in with it', async ({ page }) => {
  const admin = await fx.account('admin')
  await signIn(page, admin.email)
  // As if they had signed up with Google
  await db.update(account).set({ providerId: 'google', password: null }).where(eq(account.userId, admin.id))
  await openProfile(page, 'E2E staff')

  await page.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD)
  await page.getByLabel('Confirm new password').fill('something else')
  await page.getByRole('button', { name: 'Set password' }).click()
  await expect(page.getByText('The passwords do not match')).toBeVisible()
  await page.getByLabel('Confirm new password').fill(NEW_PASSWORD)

  const signedInAt = (minutesAgo: number) =>
    db
      .update(session)
      .set({ createdAt: new Date(Date.now() - minutesAgo * 60_000) })
      .where(eq(session.userId, admin.id))
  await signedInAt(11)
  await page.getByRole('button', { name: 'Set password' }).click()
  await expect(page.getByText('sign out, sign in again')).toBeVisible()
  expect((await authCall('/sign-in/email', { email: admin.email, password: NEW_PASSWORD })).status).toBe(401)
  await signedInAt(9)
  await page.getByRole('button', { name: 'Set password' }).click()

  await expect(page.getByText('Password set')).toBeVisible()
  await expect(page.getByLabel('Current password')).toBeVisible()
  expect((await authCall('/sign-in/email', { email: admin.email, password: NEW_PASSWORD })).status).toBe(200)
  const accounts = await db.select().from(account).where(eq(account.userId, admin.id))
  expect(accounts.map((a) => a.providerId).sort()).toEqual(['credential', 'google'])
})

test('on a phone the sidebar closes when the profile opens', async ({ page }) => {
  const admin = await fx.account('admin')
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page, admin.email)
  await page.getByRole('button', { name: 'Toggle Sidebar' }).click()
  await openProfile(page, 'E2E staff')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByLabel('Name', { exact: true })).toBeVisible()
})

test('a lost connection shows an error, also when only the sign-out of other devices fails', async ({ page }) => {
  const admin = await fx.account('admin')
  await signIn(page, admin.email)
  await openProfile(page, 'E2E staff')

  await page.route('**/api/auth/{update-user,change-password}', (route) => route.abort())
  await page.getByLabel('Name', { exact: true }).fill('Offline')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Could not reach the server')).toHaveCount(1)
  await fillPasswords(page, PASSWORD, NEW_PASSWORD)
  await expect(page.getByText('Could not reach the server')).toHaveCount(2)

  await page.unroute('**/api/auth/{update-user,change-password}')
  await page.route('**/api/auth/revoke-other-sessions', (route) => route.abort())
  await fillPasswords(page, PASSWORD, NEW_PASSWORD)
  await expect(page.getByText('Password changed, but your other devices are still signed in')).toBeVisible()
})

test('a typed password survives a failed refetch when coming back to the tab', async ({ page }) => {
  const admin = await fx.account('admin')
  await signIn(page, admin.email)
  await openProfile(page, 'E2E staff')
  await page.getByLabel('Current password').fill(PASSWORD)

  await page.clock.install()
  let refused = 0
  await page.route('**/api/auth/list-accounts', (route) => {
    refused++
    return route.abort()
  })
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
  // The first try and React Query's three retries
  await expect(async () => {
    await page.clock.runFor(5_000)
    expect(refused).toBe(4)
  }).toPass()
  await expect(page.getByLabel('Current password')).toHaveValue(PASSWORD)
})
