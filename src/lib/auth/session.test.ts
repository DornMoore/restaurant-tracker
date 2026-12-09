import { describe, expect, it } from 'vitest'
import type { Session } from '@supabase/supabase-js'
import { resolveSession } from './session'

const live = { access_token: 'a', refresh_token: 'r', expires_at: 9999999999, user: { id: 'u1' } } as unknown as Session
const expired = { access_token: 'a', refresh_token: 'r', expires_at: 1000, user: { id: 'u1' } }

function store(entries: Record<string, string>): Pick<Storage, 'length' | 'key' | 'getItem'> {
  const keys = Object.keys(entries)
  return {
    get length() {
      return keys.length
    },
    key: (i: number) => keys[i] ?? null,
    getItem: (k: string) => entries[k] ?? null,
  }
}

const none = async () => ({ data: { session: null }, error: null })
const failed = async () => ({ data: { session: null }, error: new Error('network') })

describe('resolveSession', () => {
  it('returns the session getSession provides', async () => {
    const s = await resolveSession(async () => ({ data: { session: live }, error: null }), store({}), () => true)
    expect(s).toBe(live)
  })

  it('falls back to the stored session when offline and getSession errors', async () => {
    const s = await resolveSession(
      failed,
      store({ 'sb-abc-auth-token': JSON.stringify(expired) }),
      () => false,
    )
    expect(s).toEqual(expired)
  })

  it('returns null when online and getSession yields no session', async () => {
    const s = await resolveSession(
      none,
      store({ 'sb-abc-auth-token': JSON.stringify(expired) }),
      () => true,
    )
    expect(s).toBeNull()
  })

  it('falls back to the stored session when getSession throws while offline', async () => {
    const s = await resolveSession(
      async () => {
        throw new Error('boom')
      },
      store({ 'sb-abc-auth-token': JSON.stringify(expired) }),
      () => false,
    )
    expect(s).toEqual(expired)
  })

  it('returns null for malformed JSON or a stored value without a user', async () => {
    expect(await resolveSession(failed, store({ 'sb-abc-auth-token': '{nope' }), () => false)).toBeNull()
    expect(
      await resolveSession(
        failed,
        store({ 'sb-abc-auth-token': JSON.stringify({ access_token: 'a', refresh_token: 'r' }) }),
        () => false,
      ),
    ).toBeNull()
  })

  it('ignores unrelated storage keys', async () => {
    const s = await resolveSession(failed, store({ other: JSON.stringify(expired) }), () => false)
    expect(s).toBeNull()
  })
})
