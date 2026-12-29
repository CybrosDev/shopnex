import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { shopAddressQuery } from './address-field'
import { getStoreReady } from './functions'

const RETRY_MS = 30_000

/** Undefined while checking. A failed check counts as ready, so it never hides a working store. */
export function useStoreReady(storefrontUrl: string | null | undefined) {
  const { data, isError } = useQuery({
    queryKey: ['store-ready', storefrontUrl],
    queryFn: () => getStoreReady(),
    enabled: Boolean(storefrontUrl),
    staleTime: ({ state }) => (state.data ? Infinity : 0),
    refetchInterval: ({ state }) => (state.data === false ? RETRY_MS : false),
  })
  return isError || data
}

const NOTICE = 'mb-4 rounded-lg border bg-muted px-4 py-3 text-sm md:mb-6'

export function StoreSettingUp({ ready, url }: { ready: boolean | undefined; url: string | null }) {
  const { data: address } = useQuery(shopAddressQuery)
  // Only for an owner who is not kept on the welcome page, because they also work in another shop
  if (address?.canChoose)
    return (
      <div role="status" className={NOTICE}>
        <p className="font-medium">Your shop is not set up yet</p>
        <Link to="/admin/welcome" className="underline">
          Name it and choose its address
        </Link>
      </div>
    )
  if (ready !== false || !url || address?.chosen === false) return null
  return (
    <div role="status" className={NOTICE}>
      <p className="font-medium">Your store is not open yet</p>
      <p className="text-muted-foreground">
        We are setting up {new URL(url).hostname}. This takes some time, and until then the link shows an error. Nothing
        is wrong and you do not need to do anything. You can keep adding products.
      </p>
    </div>
  )
}
