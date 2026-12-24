const UNREACHABLE = { error: { code: 'UNREACHABLE', message: 'Could not reach the server. Try again.' } }

/** authClient returns the server's errors but throws when the connection fails: this returns both */
export const authResult = <T>(request: Promise<T>) => request.catch(() => UNREACHABLE)
