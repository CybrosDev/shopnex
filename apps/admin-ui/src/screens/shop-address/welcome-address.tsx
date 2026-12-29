import { useEffect, useState } from 'react'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation } from '@tanstack/react-router'
import { orpc } from '@/lib/orpc'
import { UNNAMED_SHOP } from '@shopnex/tenancy/shop-address/contract'
import { safeNext } from '../auth/login-form'
import { AddressField, shopAddressQuery, useSettled } from './address-field'
import { changeAddress, suggestAddress } from './functions'

const NEEDS_ADDRESS = 'Your shop name can stay as it is. Type a store address in English letters, like ali-traders.'

/** The shop name to start from: none until the owner, or a store import, has given one */
export const givenName = (name: string) => (name === UNNAMED_SHOP ? '' : name)

/** The address in "Name your shop": a free one made from the name, until the owner types their own */
export function useWelcomeAddress(shopName: string) {
  const queryClient = useQueryClient()
  const next = safeNext(new URLSearchParams(useLocation().searchStr).get('next') ?? undefined)
  const { data, refetch } = useQuery(shopAddressQuery)
  const [typed, setTyped] = useState<string | null>(null)
  const name = useSettled(shopName)
  const { data: suggested } = useQuery({
    queryKey: ['shop-address', 'suggest', name],
    queryFn: () => suggestAddress({ data: { name } }),
    enabled: data?.canChoose === true,
    placeholderData: keepPreviousData,
  })
  // The settings form starts from this cached shop: without this it shows, and would save, the name from before this page
  useEffect(
    () => () => queryClient.removeQueries({ queryKey: orpc.admin.shop.get.queryKey(), type: 'inactive' }),
    [queryClient],
  )
  if (!data) {
    const save = async () => {
      // Null is a shop without an address of its own
      if (data === null) return
      const { data: loaded } = await refetch({ throwOnError: true })
      if (loaded?.canChoose) throw new Error('Check your store address, then press Continue.')
    }
    return { field: null, next, save }
  }
  if (!data.canChoose) return { field: null, next, save: async () => {} }
  return {
    next,
    field: (
      <AddressField
        value={typed ?? suggested ?? ''}
        onChange={setTyped}
        root={data.root}
        current={data.slug}
        placeholder={suggested ?? undefined}
        description={
          suggested
            ? 'Customers open your store here. You can choose it only once. Leave it empty to use the one made from your shop name.'
            : 'Customers open your store here. You can choose it only once. Use English letters and numbers.'
        }
      />
    ),
    save: async (details: { name: string; currency: string }) => {
      // Asked again: the name may have changed, or the address been taken, since the field showed it
      const slug = typed || (await suggestAddress({ data: { name: shopName } }))
      if (!slug) throw new Error(NEEDS_ADDRESS)
      if (!typed && slug !== suggested) {
        // They choose only once, so never one they have not seen
        queryClient.setQueryData(['shop-address', 'suggest', shopName], slug)
        throw new Error(`Your store address will be ${slug}. Press Continue to use it.`)
      }
      await changeAddress({ data: { slug, details } })
      await queryClient.invalidateQueries({ queryKey: shopAddressQuery.queryKey })
    },
  }
}
