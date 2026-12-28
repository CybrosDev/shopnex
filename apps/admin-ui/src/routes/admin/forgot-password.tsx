import { createFileRoute } from '@tanstack/react-router'
import { ShopnexBrand } from '@/components/admin/shopnex-logo'
import { ForgotForm } from '@/screens/password-reset/forgot-form'

export const Route = createFileRoute('/admin/forgot-password')({
  staticData: { standalone: true },
  component: ForgotPasswordPage,
})

function ForgotPasswordPage() {
  return (
    <div className="flex min-h-svh w-full items-center justify-center p-6 md:p-10">
      <div className="w-full max-w-md">
        <ShopnexBrand />
        <ForgotForm />
      </div>
    </div>
  )
}
