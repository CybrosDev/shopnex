const MESSAGES: Record<string, string> = {
  email_does_not_match:
    'That account uses a different email address. Choose the one with the same email as your profile.',
  account_already_linked_to_different_user: 'That account is already connected to another user here.',
  // Also what an unverified email at the provider comes back as
  unable_to_link_account:
    'We couldn’t connect that account. Check that its email address is verified there, then try again.',
  access_denied: 'Connecting was cancelled.',
}

/** For the code in /admin/profile?error=... after connecting a provider failed */
export const connectErrorMessage = (code: string) =>
  MESSAGES[code] ?? 'We couldn’t connect that account. Please try again.'
