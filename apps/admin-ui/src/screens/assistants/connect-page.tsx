import { useMutation } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { ShopnexBrand } from '@/components/admin/shopnex-logo'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { approveConnectRequest, type loadConnectRequest } from './functions'

type Props = {
  canConnect: boolean
  request: Awaited<ReturnType<typeof loadConnectRequest>>
  packed: string
}

// The route's headers stop a direct load in a frame, but signing in inside one gets here without loading the page anew
const isFramed = () => typeof window !== 'undefined' && window.self !== window.top

export function ConnectPage({ canConnect, request, packed }: Props) {
  const [write, setWrite] = useState(false)
  const [customers, setCustomers] = useState(false)
  const approve = useMutation({
    mutationFn: (shownShop: string) =>
      approveConnectRequest({ data: { packed, shownShop, access: { write, customers } } }),
    onSuccess: (href) => window.location.assign(href),
    onError: (error) => toast.error(error.message),
  })
  if (isFramed())
    return <Shell title="Open this page in its own tab" description="It cannot be used inside another website." />
  if (!canConnect)
    return <Shell title="Ask the shop owner" description="Only shop owners and admins can connect an AI assistant." />
  if (!request)
    return (
      <Shell
        title="This request is not valid"
        description="Go back to your assistant and press Connect again. The address to connect is in Settings → AI."
      />
    )
  // A desktop app opens next to the browser, so this tab stays
  if (approve.data && !approve.data.startsWith('http'))
    return (
      <Shell title="Allowed" description={`Go back to ${request.assistant} to finish. You can close this tab.`}>
        <CardFooter className="justify-end">
          <Button variant="outline" nativeButton={false} render={<a href={approve.data} />}>
            Open the app again
          </Button>
        </CardFooter>
      </Shell>
    )
  // Stays busy on success: the browser is about to leave
  const busy = approve.isPending || approve.isSuccess
  return (
    <Shell
      title={
        <>
          Allow <bdi>{request.assistant}</bdi> to use your shop?
        </>
      }
      description={`Shop: ${request.shopName}`}
    >
      <CardContent className="space-y-2 text-sm">
        <fieldset className="space-y-2">
          <legend className="sr-only">What it may do</legend>
          <Choice
            type="radio"
            checked={!write}
            onChange={() => setWrite(false)}
            label="Only look"
            hint="Products, stock, orders, sales and discounts. Orders include the buyer's name, email, phone number and address."
          />
          <Choice
            type="radio"
            checked={write}
            onChange={() => setWrite(true)}
            label="Look and make changes"
            hint="Also edit products, prices, stock and discounts, and mark orders paid, shipped or cancelled (which can refund them)."
          />
        </fieldset>
        <Choice
          type="checkbox"
          checked={customers}
          onChange={() => setCustomers(!customers)}
          label="Also see the customer list"
          hint="Names, emails, phone numbers and your custom fields. Leave this off unless you need it."
        />
        <p className="pt-2">
          Access goes to <strong className="break-all">{request.destination}</strong>. Only allow it if you started this
          yourself and know this name. You can disconnect it any time in Settings → AI.
        </p>
        <p className="text-muted-foreground">Wrong shop? Switch shops, then press Connect again in your assistant.</p>
      </CardContent>
      <CardFooter className="justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={() => window.location.assign(request.cancelHref)}>
          Cancel
        </Button>
        <Button disabled={busy} onClick={() => approve.mutate(request.shopId)}>
          {busy ? 'Connecting…' : 'Allow'}
        </Button>
      </CardFooter>
    </Shell>
  )
}

type ChoiceProps = {
  type: 'radio' | 'checkbox'
  checked: boolean
  onChange: () => void
  label: string
  hint: string
}

function Choice({ type, checked, onChange, label, hint }: ChoiceProps) {
  return (
    <label className="flex cursor-pointer gap-3 rounded-md border p-3 has-checked:border-primary">
      <input type={type} name={type} checked={checked} onChange={onChange} className="mt-0.5 size-4 accent-primary" />
      <span>
        <span className="block font-medium">{label}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
    </label>
  )
}

function Shell({ title, description, children }: { title: ReactNode; description: string; children?: ReactNode }) {
  return (
    <div className="mx-auto flex w-full max-w-md flex-col items-center py-4 md:py-8">
      <ShopnexBrand />
      <Card className="w-full">
        <CardHeader>
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        {children}
      </Card>
    </div>
  )
}
