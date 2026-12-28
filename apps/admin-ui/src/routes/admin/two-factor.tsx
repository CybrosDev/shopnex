import { createFileRoute } from '@tanstack/react-router'
import { ShopnexBrand } from '@/components/admin/shopnex-logo'
import { CodeForm } from '@/screens/two-factor/code-form'

export const Route = createFileRoute('/admin/two-factor')({
  staticData: { standalone: true },
  validateSearch: (search: Record<string, unknown>): { next?: string } => ({
    next: typeof search.next === 'string' ? search.next : undefined,
  }),
  component: TwoFactorPage,
})

function TwoFactorPage() {
  const { next } = Route.useSearch()
  return (
    <div className="flex min-h-svh w-full items-center justify-center p-6 md:p-10">
      <div className="w-full max-w-md">
        <ShopnexBrand />
        <CodeForm next={next} />
      </div>
    </div>
  )
}
