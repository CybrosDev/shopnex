const MESSAGES: Record<string, string> = {
  INVALID_PASSWORD: 'That is not your password',
  INVALID_CODE: 'That code is not right. Enter the one your app shows now.',
  INVALID_BACKUP_CODE: 'That backup code is not right, or it was used before',
  ACCOUNT_TEMPORARILY_LOCKED: 'Too many wrong codes. Wait 15 minutes, then log in again.',
}

/** The login behind this code is over: only entering the password again helps */
export const LOGIN_OVER = ['INVALID_TWO_FACTOR_COOKIE', 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE']

export const twoFactorError = (error: { code?: string; message?: string }) =>
  MESSAGES[error.code ?? ''] ?? error.message ?? 'Something went wrong. Try again.'
