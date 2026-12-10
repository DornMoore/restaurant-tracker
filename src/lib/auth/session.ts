import type { Session } from '@supabase/supabase-js'

type GetSession = () => Promise<{ data: { session: Session | null }; error: unknown }>

const STORAGE_KEY = /^sb-.+-auth-token$/

/** Reads the session supabase-js persisted in localStorage, without validating expiry. */
function readStoredSession(storage: Pick<Storage, 'length' | 'key' | 'getItem'>): Session | null {
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)
    if (!key || !STORAGE_KEY.test(key)) continue
    try {
      const parsed = JSON.parse(storage.getItem(key) ?? 'null')
      if (
        parsed &&
        typeof parsed === 'object' &&
        parsed.user &&
        typeof parsed.access_token === 'string' &&
        typeof parsed.refresh_token === 'string'
      ) {
        return parsed as Session
      }
    } catch {
      // malformed value: treat as no session
    }
  }
  return null
}

/**
 * True for transient network failures (e.g. a dead connection while the device
 * still reports online). A revoked or invalid token is not retryable.
 */
function isRetryableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { name?: unknown; status?: unknown }
  return e.name === 'AuthRetryableFetchError' || e.status === 0 || error instanceof TypeError
}

/**
 * Resolves the current session, tolerating being offline: supabase-js can't
 * refresh an expired token without a network, so getSession() reports no
 * session. While offline we trust the persisted session instead so the user
 * isn't bounced to login. While online, a null session means a real sign-out.
 */
export async function resolveSession(
  getSession: GetSession,
  storage: Pick<Storage, 'length' | 'key' | 'getItem'>,
  isOnline: () => boolean,
): Promise<Session | null> {
  let retryable = false
  try {
    const { data, error } = await getSession()
    if (data.session) return data.session
    retryable = isRetryableError(error)
  } catch {
    // fall through to the offline check
  }
  return !isOnline() || retryable ? readStoredSession(storage) : null
}
