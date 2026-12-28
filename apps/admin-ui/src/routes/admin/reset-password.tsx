import { createFileRoute } from '@tanstack/react-router'
import { ShopnexBrand } from '@/components/admin/shopnex-logo'
import { ResetForm } from '@/screens/password-reset/reset-form'

export const Route = createFileRoute('/admin/reset-password')({
  staticData: { standalone: true },
  component: ResetPasswordPage,
})

function ResetPasswordPage() {
  return (
    <div className="flex min-h-svh w-full items-center justify-center p-6 md:p-10">
      <div className="w-full max-w-md">
        <ShopnexBrand />
        <ResetForm />
      </div>
    </div>
  )
}
