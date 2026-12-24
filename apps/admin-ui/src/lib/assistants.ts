import type { ApiScope } from '@shopnex/core/schema'

export type AssistantAccess = { write: boolean; customers: boolean }

export const assistantScopes = ({ write, customers }: AssistantAccess): ApiScope[] => [
  ...(['products', 'orders', 'discounts'] as const).map((r) => `${write ? 'write' : 'read'}_${r}` as const),
  ...(customers ? (['read_customers'] as const) : []),
]

// Connected assistants are ordinary API tokens; the name tells them apart
const PREFIX = 'Connected assistant: '
export const assistantTokenName = (assistant: string) => PREFIX + assistant
export const assistantOf = (tokenName: string) => (tokenName.startsWith(PREFIX) ? tokenName.slice(PREFIX.length) : null)
