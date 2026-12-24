import { queryOptions } from '@tanstack/react-query'
import { authClient } from '@shopnex/auth/client'

/** The ways this user can sign in: a password ('credential') and any connected providers */
export const accountsQuery = (userId: string) =>
  queryOptions({
    // Signing out keeps this cache, so the next user in the tab needs a key of their own
    queryKey: ['profile', 'accounts', userId],
    queryFn: async () => {
      const { data, error } = await authClient.listAccounts()
      if (error) throw new Error(error.message ?? 'Could not load your sign-in methods')
      return data
    },
  })
