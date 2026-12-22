// The name of the person, and the stock check on demand.
import { setTimeout as sleep } from 'node:timers/promises'
import { Hono } from 'hono'
import { currencyOf } from '../costing'
import { checkDrift } from '../drift'
import { InputError } from '../input'
import { log } from '../log'
import { countToCost } from '../opening-costs'
import { SettingsPage } from '../pages/settings'
import { users } from '../schema'
import { text } from '../text'
import { type Deps, keyOf, readForm, readShop, staffNames, zoneOf } from './shared'

const MAX_NAME = 60
/** How long "Check now" waits for the check, which goes on afterwards */
const CHECK_WAIT_MS = 9000

export function settingsRoutes({ shopnex, db }: Deps) {
  const app = new Hono()

  app.get('/settings', async (c) => {
    const session = await shopnex.authenticate(c)
    const key = keyOf(session)
    const name = (await staffNames(db, key)).get(session.userId)
    const checkedAt = (await readShop(db, key))?.checkedAt ?? null
    const toCost = await countToCost(db, key, await currencyOf(db, key))
    return c.html(<SettingsPage name={name} checkedAt={checkedAt} toCost={toCost} zone={zoneOf(c)} />)
  })

  app.post('/api/name', async (c) => {
    const session = await shopnex.authenticate(c)
    const name = (await readForm(c))('name')
    if (!name || [...name].length > MAX_NAME) throw new InputError(text.input.name)
    await db
      .insert(users)
      .values({ ...keyOf(session), userId: session.userId, name })
      .onConflictDoUpdate({ target: [users.instance, users.shopId, users.userId], set: { name } })
    return c.json({ message: text.settings.nameSaved })
  })

  app.post('/api/check-now', async (c) => {
    const session = await shopnex.authenticate(c)
    const key = keyOf(session)
    if ((await readShop(db, key))?.syncState !== 'ready') throw new InputError(text.settings.notReady)
    const outcome = await Promise.race([
      checkDrift(db, session).then(
        () => 'checked' as const,
        (error: unknown) => {
          log.error({ err: error, ...key }, 'Stock check failed')
          return 'checkFailed' as const
        },
      ),
      sleep(CHECK_WAIT_MS, 'checking' as const, { ref: false }),
    ])
    const message = text.settings[outcome]
    return outcome === 'checkFailed' ? c.json({ error: message }, 502) : c.json({ message })
  })

  return app
}
