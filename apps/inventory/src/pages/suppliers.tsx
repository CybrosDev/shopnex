import { Button, Card, Disclosure, Disclosures, Form, Inline, Text, TextField } from '@shopnex/app/ui'
import type { Supplier } from '../purchasing'
import { text } from '../text'
import { Layout, Pager } from './layout'

const t = text.suppliers

const SupplierForm = ({ supplier }: { supplier?: Supplier }) => (
  <Form action="/api/suppliers" reload>
    {supplier && <input type="hidden" name="id" value={supplier.id} />}
    <TextField label={t.name} name="name" value={supplier?.name} required />
    <TextField label={t.contact} name="contact" value={supplier?.contact} help={t.contactHelp} />
    <TextField label={t.notes} name="notes" value={supplier?.notes} multiline />
    <Inline>
      <Button>{t.save}</Button>
      {supplier && (
        <Button
          variant="secondary"
          action={`/api/suppliers/${supplier.id}/archive`}
          confirm={{ title: t.archiveTitle, message: t.archiveHelp, label: t.archive }}
          reload
        >
          {t.archive}
        </Button>
      )}
    </Inline>
  </Form>
)

export const SuppliersPage = ({ rows, page, pages }: { rows: Supplier[]; page: number; pages: number }) => (
  <Layout tab="suppliers" title={text.title}>
    <Disclosures>
      <Disclosure title={t.add} open={rows.length === 0}>
        <SupplierForm />
      </Disclosure>
    </Disclosures>
    {rows.length === 0 ? (
      <Card>
        <Text tone="subdued">{t.empty}</Text>
      </Card>
    ) : (
      <Disclosures>
        {rows.map((supplier) => (
          <Disclosure title={supplier.name} summary={supplier.contact}>
            <SupplierForm supplier={supplier} />
          </Disclosure>
        ))}
      </Disclosures>
    )}
    <Pager page={page} pages={pages} at={(n) => `/suppliers?page=${n}`} />
  </Layout>
)
