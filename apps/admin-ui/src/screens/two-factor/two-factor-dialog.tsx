import { useState } from 'react'
import { toast } from 'sonner'
import { CopyIcon } from 'lucide-react'
import { twoFactorAuth } from '@shopnex/auth/two-factor-client'
import { FormError, TextField, useZodForm } from '@/components/admin/form'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { FieldGroup } from '@/components/ui/field'
import { authResult } from '../profile/auth-result'
import { twoFactorError } from './errors'
import { QrCode } from './qr-code'
import { passwordInput, totpInput } from './two-factor.schema'

export type TwoFactorAction = 'on' | 'off' | 'codes'

const PASSWORD_STEP: Record<TwoFactorAction, { title: string; description: string; submit: string }> = {
  on: {
    title: 'Turn on two-factor login',
    description: 'You need an authenticator app on your phone, such as Google Authenticator or Authy.',
    submit: 'Continue',
  },
  off: {
    title: 'Turn off two-factor login?',
    description: 'Your password alone will be enough to log in. Your backup codes stop working.',
    submit: 'Turn off',
  },
  codes: {
    title: 'Get new backup codes',
    description: 'The codes you have now stop working.',
    submit: 'Get new codes',
  },
}

type Step = { name: 'password' } | { name: 'scan'; uri: string; codes: string[] } | { name: 'codes'; codes: string[] }

export function TwoFactorDialog({ action, onClose }: { action: TwoFactorAction; onClose: (done: boolean) => void }) {
  const [step, setStep] = useState<Step>({ name: 'password' })
  // The codes are shown once: a click beside the dialog must not take them away
  const saving = step.name === 'codes'
  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose(false)}>
      <DialogContent showCloseButton={!saving}>
        {step.name === 'password' && <PasswordStep action={action} onStep={setStep} onClose={onClose} />}
        {step.name === 'scan' && <ScanStep {...step} onStep={setStep} />}
        {step.name === 'codes' && <CodesStep codes={step.codes} onClose={() => onClose(true)} />}
      </DialogContent>
    </Dialog>
  )
}

function PasswordStep({
  action,
  onStep,
  onClose,
}: {
  action: TwoFactorAction
  onStep: (step: Step) => void
  onClose: (done: boolean) => void
}) {
  const text = PASSWORD_STEP[action]
  const form = useZodForm(passwordInput, { defaultValues: { password: '' } })

  const failed = (error: { code?: string; message?: string }) =>
    form.setError(
      error.code === 'INVALID_PASSWORD' ? 'password' : 'root',
      { message: twoFactorError(error) },
      { shouldFocus: true },
    )

  const onSubmit = form.handleSubmit(async ({ password }) => {
    if (action === 'off') {
      const { error } = await authResult(twoFactorAuth.disable({ password }))
      return error ? failed(error) : onClose(true)
    }
    if (action === 'codes') {
      const made = await authResult(twoFactorAuth.generateBackupCodes({ password }))
      return made.error ? failed(made.error) : onStep({ name: 'codes', codes: made.data.backupCodes })
    }
    const begun = await authResult(twoFactorAuth.enable({ password }))
    if (begun.error) return failed(begun.error)
    if (begun.data.method === 'totp') onStep({ name: 'scan', uri: begun.data.totpURI, codes: begun.data.backupCodes })
  })

  const { isSubmitting } = form.formState
  return (
    <form onSubmit={onSubmit} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{text.title}</DialogTitle>
        <DialogDescription>{text.description}</DialogDescription>
      </DialogHeader>
      <FieldGroup>
        <TextField
          control={form.control}
          name="password"
          label="Your password"
          type="password"
          autoComplete="current-password"
        />
        <FormError form={form} />
      </FieldGroup>
      <DialogFooter>
        <Button type="submit" variant={action === 'off' ? 'destructive' : 'default'} disabled={isSubmitting}>
          {text.submit}
        </Button>
      </DialogFooter>
    </form>
  )
}

function ScanStep({ uri, codes, onStep }: { uri: string; codes: string[]; onStep: (step: Step) => void }) {
  const form = useZodForm(totpInput, { defaultValues: { code: '' } })
  const secret = new URL(uri).searchParams.get('secret') ?? ''

  const onSubmit = form.handleSubmit(async ({ code }) => {
    const { error } = await authResult(twoFactorAuth.verifyTotp({ code }))
    if (error) {
      form.setError('code', { message: twoFactorError(error) }, { shouldFocus: true })
      return
    }
    onStep({ name: 'codes', codes })
  })

  const { isSubmitting } = form.formState
  return (
    <form onSubmit={onSubmit} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Scan this code</DialogTitle>
        <DialogDescription>
          Scan it with your authenticator app, then enter the 6 digits the app shows.
        </DialogDescription>
      </DialogHeader>
      <QrCode value={uri} label="QR code for your authenticator app" />
      <p className="text-center text-xs text-muted-foreground">
        Can’t scan it? Enter this key in the app:
        <code className="mt-1 block font-mono break-all text-foreground select-all">{secret}</code>
      </p>
      <FieldGroup>
        <TextField control={form.control} name="code" label="Code" autoComplete="one-time-code" inputMode="numeric" />
        <FormError form={form} />
      </FieldGroup>
      <DialogFooter>
        <Button type="submit" disabled={isSubmitting}>
          Turn on
        </Button>
      </DialogFooter>
    </form>
  )
}

function CodesStep({ codes, onClose }: { codes: string[]; onClose: () => void }) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>Save your backup codes</DialogTitle>
        <DialogDescription>
          If you lose your phone, one of these gets you in. Each works once. Keep them somewhere safe: we won’t show
          them again.
        </DialogDescription>
      </DialogHeader>
      <ul aria-label="Backup codes" className="grid grid-cols-2 gap-2 rounded-lg border p-4 font-mono text-sm">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <DialogFooter>
        <Button
          variant="outline"
          onClick={async () => {
            await navigator.clipboard.writeText(codes.join('\n'))
            toast.success('Backup codes copied')
          }}
        >
          <CopyIcon />
          Copy
        </Button>
        <Button onClick={onClose}>I saved them</Button>
      </DialogFooter>
    </>
  )
}
