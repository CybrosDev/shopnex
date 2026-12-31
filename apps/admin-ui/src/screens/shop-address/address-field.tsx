import { useEffect, useId, useState } from 'react'
import { queryOptions, useQuery } from '@tanstack/react-query'
import { TriangleAlertIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { checkAddress, getShopAddress } from './functions'

export const shopAddressQuery = queryOptions({ queryKey: ['shop-address'], queryFn: () => getShopAddress() })

const TYPING_MS = 300

/** The value once typing pauses, so not every key asks the server */
export function useSettled(value: string) {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), TYPING_MS)
    return () => clearTimeout(timer)
  }, [value])
  return settled
}

/** An address to choose, with whether it is free. `shopId` is for a super admin changing another shop. */
export function AddressField({
  value,
  onChange,
  root,
  current,
  shopId,
  placeholder,
  description,
}: {
  value: string
  onChange: (slug: string) => void
  root: string
  current: string
  shopId?: string
  placeholder?: string
  description: string
}) {
  const id = useId()
  const settled = useSettled(value)
  const check = useQuery({
    queryKey: ['shop-address', 'check', shopId, settled],
    queryFn: () => checkAddress({ data: { slug: settled, shopId } }),
    enabled: settled !== '' && settled !== current,
  })
  const result = value === settled && value !== '' && value !== current ? check.data : undefined
  return (
    <Field data-invalid={result?.available === false || undefined}>
      <FieldLabel htmlFor={id}>Store address</FieldLabel>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value.toLowerCase().replace(/\s/g, '-'))}
          placeholder={placeholder}
          maxLength={60}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={result?.available === false || undefined}
          aria-describedby={`${id}-status`}
        />
        <span className="shrink-0 text-sm text-muted-foreground">.{root}</span>
      </div>
      <div id={`${id}-status`} aria-live="polite" className="flex flex-wrap items-center gap-x-2 text-sm">
        {result?.available && <span className="text-muted-foreground">This address is available.</span>}
        {result?.missingInDns && (
          <div className="mt-1 flex w-full gap-2 rounded-lg border border-amber-500/40 bg-amber-50 p-3 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
            <span>
              It is not in DNS yet. Add it in Cloudflare (Proxied) before you save: emails and checkout link to it right
              away.
            </span>
          </div>
        )}
        {result?.available === false && <FieldError>{result.message}</FieldError>}
        {result && result.suggestions.length > 0 && (
          <div className="flex w-full flex-wrap items-center gap-x-3">
            <span className="text-muted-foreground">Available addresses:</span>
            {result.suggestions.map((slug) => (
              <Button key={slug} type="button" variant="link" size="sm" className="px-0" onClick={() => onChange(slug)}>
                {slug}
              </Button>
            ))}
          </div>
        )}
      </div>
      <FieldDescription>{description}</FieldDescription>
    </Field>
  )
}
