import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { FieldError, FieldGroup } from '@/components/ui/field'
import { clearAdminContext } from '@/lib/admin-context'
import { orpc } from '@/lib/orpc'
import { AddressField, shopAddressQuery } from './address-field'
import { changeAddress, needsDnsRecord } from './functions'

function AddressDialog({
  current,
  root,
  shopId,
  description,
  onClose,
}: {
  current: string
  root: string
  shopId: string
  description: string
  onClose: () => void
}) {
  const router = useRouter()
  const queryClient = useQueryClient()
  const [slug, setSlug] = useState(current)
  const change = useMutation({
    mutationFn: () => changeAddress({ data: { slug, shopId } }),
    onSuccess: async () => {
      onClose()
      toast.success('Store address changed')
      // The header links to the store (server-rendered)
      clearAdminContext(router)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: shopAddressQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: orpc.admin.platform.shops.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.admin.shop.key() }),
        router.invalidate(),
      ])
    },
  })
  const submit = (event: FormEvent) => {
    event.preventDefault()
    change.mutate()
  }
  return (
    <Dialog open onOpenChange={(open) => !open && !change.isPending && onClose()}>
      <DialogContent>
        <form onSubmit={submit} noValidate>
          <FieldGroup>
            <DialogHeader>
              <DialogTitle>Change store address</DialogTitle>
              <DialogDescription>{description}</DialogDescription>
            </DialogHeader>
            <AddressField
              value={slug}
              onChange={setSlug}
              root={root}
              current={current}
              shopId={shopId}
              description="English letters, numbers and hyphens."
            />
            {change.error && <FieldError>{change.error.message}</FieldError>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={change.isPending} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={change.isPending || !slug || slug === current}>
                {change.isPending ? 'Saving…' : 'Save address'}
              </Button>
            </DialogFooter>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** Platform: marks a shop whose DNS record the super admin still has to add */
function DnsPending({ shop }: { shop: { id: string; slug: string } }) {
  const { data: pending } = useQuery({
    queryKey: ['shop-address', 'dns', shop.id, shop.slug],
    queryFn: () => needsDnsRecord({ data: { shopId: shop.id } }),
  })
  return pending ? <Badge variant="destructive">DNS pending</Badge> : null
}

/** Platform: a super admin changes the address of any shop */
export function ChangeAddress({ shop }: { shop: { id: string; name: string; slug: string } }) {
  const [open, setOpen] = useState(false)
  const { data } = useQuery(shopAddressQuery)
  if (!data) return null
  return (
    <div className="flex flex-col items-start gap-1">
      <DnsPending shop={shop} />
      <Button
        variant="outline"
        size="sm"
        aria-label={`Change the address of ${shop.name}`}
        onClick={() => setOpen(true)}
      >
        Change address
      </Button>
      {open && (
        <AddressDialog
          current={shop.slug}
          root={data.root}
          shopId={shop.id}
          description={`For ${shop.name}. The old address keeps opening the store.`}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  )
}
