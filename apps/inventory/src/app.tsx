// The routes. The embedded pages need a session token, which nav.js refreshes on every move between them.
//
//   GET  /            Overview
//   GET  /stock       Stock
//   GET  /settings    Settings
//   GET  /nav.js      The script that moves between pages with a fresh session token
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { Card, Text } from '@shopnex/app/ui'
import type { ShopnexApp } from '@shopnex/app'
import type { Db } from './db'
import { log } from './log'
import { Layout, type Tab } from './pages/layout'
import { text } from './text'

const navJs = readFileSync(new URL('./nav.js', import.meta.url), 'utf8')

export function buildApp(deps: { shopnex: ShopnexApp; db: Db; appUrl: string }) {
  const { shopnex } = deps
  const app = new Hono()
  app.route('/', shopnex.routes)

  app.get('/nav.js', (c) => c.body(navJs, 200, { 'content-type': 'text/javascript', 'cache-control': 'max-age=300' }))

  // ponytail: placeholder bodies, the screens of the following tasks replace them
  const page = (path: string, tab: Tab) =>
    app.get(path, async (c) => {
      await shopnex.authenticate(c.req.raw)
      return c.html(
        <Layout tab={tab} title={text.title}>
          <Card>
            <Text tone="subdued">{text[tab].empty}</Text>
          </Card>
        </Layout>,
      )
    })
  page('/', 'overview')
  page('/stock', 'stock')
  page('/settings', 'settings')

  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse()
    log.error('%s %s failed: %s', c.req.method, c.req.path, error)
    return c.text('Something went wrong', 500)
  })

  return app
}
