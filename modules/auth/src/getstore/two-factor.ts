// Two-factor login for staff: a code from an authenticator app after the password. Better Auth's plugin does the security
// work; this holds its settings, its tables and what the plugin leaves out. Google and GitHub sign-in ask for no code:
// they rely on the provider's own protection.
import { createAuthMiddleware } from 'better-auth/api'
import { twoFactor } from 'better-auth/plugins'
import type { BetterAuthPlugin } from 'better-auth'
import { and, eq, like, or } from 'drizzle-orm'
import { boolean, integer, pgTableCreator, text, timestamp } from 'drizzle-orm/pg-core'
import { db, prepareDatabase } from '@shopnex/db'
import { verification } from '../auth.schema'

// modules/db/src/getstore/tables.ts creates these. pgTableCreator and not pgTable: `modules:check` wants every pgTable
// where drizzle-kit finds it, which would put our columns in upstream's migrations.
const table = pgTableCreator((name) => name)

/** Upstream's `user` table (modules/core) with our column. A test fails when upstream's has a column this one lacks. */
export const userTable = table('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  role: text('role').default('user'),
  banned: boolean('banned').default(false),
  banReason: text('ban_reason'),
  banExpires: timestamp('ban_expires'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
  twoFactorEnabled: boolean('getstore_two_factor_enabled').notNull().default(false),
})

export const twoFactorTable = table('getstore_two_factor', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().unique(),
  // Both encrypted by the plugin with the app's secret
  secret: text('secret').notNull(),
  backupCodes: text('backup_codes').notNull(),
  verified: boolean('verified').notNull().default(false),
  failedVerificationCount: integer('failed_verification_count').notNull().default(0),
  lockedUntil: timestamp('locked_until'),
})

/** Every device asks for a code again, and a login waiting for its code has to start over */
export async function forgetTrustedDevices(userId: string) {
  await db
    .delete(verification)
    .where(
      and(
        eq(verification.value, userId),
        or(like(verification.identifier, 'trust-device-%'), like(verification.identifier, '2fa-%')),
      ),
    )
}

/** For someone who lost their phone and their backup codes. False when nobody has this address. */
export async function turnOffTwoFactor(email: string) {
  const [found] = await db
    .update(userTable)
    .set({ twoFactorEnabled: false })
    .where(eq(userTable.email, email.trim().toLowerCase()))
    .returning({ id: userTable.id })
  if (!found) return false
  await db.delete(twoFactorTable).where(eq(twoFactorTable.userId, found.id))
  await forgetTrustedDevices(found.id)
  return true
}

export const twoFactorPlugins = [
  twoFactor({
    issuer: 'GetStore',
    trustDeviceMaxAge: 30 * 24 * 60 * 60,
    accountLockout: { maxFailedAttempts: 10, durationSeconds: 15 * 60 },
  }),
  {
    id: 'getstore-two-factor',
    hooks: {
      before: [
        {
          // Scripts (demo:seed, create-super-admin) may make an account before a server ever started and added our column
          matcher: () => true,
          handler: createAuthMiddleware(async () => prepareDatabase()),
        },
      ],
      after: [
        {
          // The plugin forgets only the device that turns it off: the others would still be trusted once it is on again
          matcher: (ctx) => ctx.path === '/two-factor/disable',
          handler: createAuthMiddleware(async (ctx) => {
            // Set only when it worked
            const user = ctx.context.newSession?.user
            if (user) await forgetTrustedDevices(user.id)
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin,
] as const
