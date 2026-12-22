import { Button, Card, Form, Inline, Text, TextField } from '@shopnex/app/ui'
import { text } from '../text'
import { Layout, LinkButton, formatDate } from './layout'

const t = text.settings

export const SettingsPage = ({
  name,
  checkedAt,
  toCost,
  zone,
}: {
  name?: string
  checkedAt: Date | null
  /** How many items have units without a cost */
  toCost: number
  zone?: string
}) => (
  <Layout tab="settings" title={text.title}>
    <Card>
      <Form action="/api/name" reload>
        <TextField label={t.name} name="name" value={name} help={t.nameHelp} autocomplete="name" required />
        <Inline>
          <Button>{t.saveName}</Button>
        </Inline>
      </Form>
    </Card>
    <Card title={text.costs.title} description={text.costs.subtitle}>
      <Text>{toCost > 0 ? t.toCost(toCost) : text.costs.empty}</Text>
      {toCost > 0 && (
        <Inline>
          <LinkButton href="/costs">{t.enterCosts}</LinkButton>
        </Inline>
      )}
    </Card>
    <Card title={t.check} description={t.checkHelp}>
      <Text>{checkedAt ? t.lastCheck(formatDate(checkedAt, zone)) : t.never}</Text>
      <Inline>
        <Button variant="secondary" action="/api/check-now" reload>
          {t.checkNow}
        </Button>
      </Inline>
    </Card>
  </Layout>
)
