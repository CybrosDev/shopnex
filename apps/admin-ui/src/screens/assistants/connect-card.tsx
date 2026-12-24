import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CopyIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldLabel } from '@/components/ui/field'
import { assistantOf } from '@/lib/assistants'
import { formatDateTime } from '@/lib/format'
import { orpc } from '@/lib/orpc'
import { scopeSummary } from '@/lib/scopes'
import { getAssistantAddress } from './functions'
import { NOTES, QUESTIONS, STEPS } from './guide'

export function ConnectAssistantCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Connect an AI assistant</CardTitle>
        <CardDescription>
          Let the AI assistant you already use answer questions about your sales, stock and orders, or make changes for
          you.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <Address />
        <Guide />
        <ConnectedAssistants />
      </CardContent>
    </Card>
  )
}

function Address() {
  const { data: address = '', error } = useQuery({
    queryKey: ['assistant-address'],
    queryFn: () => getAssistantAddress(),
  })
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address)
      toast.success('Copied')
    } catch {
      toast.error('Could not copy. Select the address and copy it yourself')
    }
  }
  return (
    <Field>
      <FieldLabel>Address to connect</FieldLabel>
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 rounded-md border bg-muted px-3 py-2 font-mono text-xs break-all">
          {address || (error ? 'Could not load the address. Reload the page' : '…')}
        </code>
        <Button variant="outline" disabled={!address} onClick={() => void copy()}>
          <CopyIcon />
          Copy
        </Button>
      </div>
    </Field>
  )
}

const Guide = () => (
  <div className="space-y-4 text-sm">
    <Section title="How to connect">
      <ol className="list-decimal space-y-1.5 ps-5">
        {STEPS.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
    </Section>
    <Section title="Then ask, for example">
      <Bullets items={QUESTIONS} />
    </Section>
    <Section title="Good to know">
      <Bullets items={NOTES} />
    </Section>
  </div>
)

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section>
    <h3 className="mb-2 font-medium">{title}</h3>
    {children}
  </section>
)

const Bullets = ({ items }: { items: string[] }) => (
  <ul className="list-disc space-y-1.5 ps-5 text-muted-foreground">
    {items.map((item) => (
      <li key={item}>{item}</li>
    ))}
  </ul>
)

function ConnectedAssistants() {
  const queryClient = useQueryClient()
  const { data: tokens = [], error, isPending } = useQuery(orpc.admin.apiTokens.list.queryOptions())
  const revoke = useMutation(
    orpc.admin.apiTokens.revoke.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.admin.apiTokens.key() })
        toast.success('Disconnected')
      },
      onError: (error) => toast.error(error.message),
    }),
  )
  const connected = tokens.filter((t) => !t.revokedAt && assistantOf(t.name))
  return (
    <Section title="Connected assistants">
      {connected.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {error ? 'Could not load the list. Reload the page.' : isPending ? 'Loading…' : 'None yet.'}
        </p>
      ) : (
        <ul className="divide-y rounded-md border">
          {connected.map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
              <div className="min-w-0">
                <div className="font-medium">{assistantOf(t.name)}</div>
                <div className="text-xs text-muted-foreground">
                  {scopeSummary(t.scopes)} ·{' '}
                  {t.lastUsedAt ? `Last used ${formatDateTime(t.lastUsedAt)}` : 'Not used yet'}
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate({ id: t.id })}
              >
                Disconnect
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}
