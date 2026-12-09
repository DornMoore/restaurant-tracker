import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js'
import { resolveSession } from './session'

export const supabase: SupabaseClient = createClient(
  import.meta.env.VITE_SUPABASE_URL,
  import.meta.env.VITE_SUPABASE_ANON_KEY,
  { auth: { persistSession: true, autoRefreshToken: true } },
)

let currentSession: Session | null = null
const listeners = new Set<(s: Session | null) => void>()

function setSession(session: Session | null) {
  currentSession = session
  listeners.forEach((cb) => cb(session))
}

// Starts at module load so the router guard can await it before deciding
// whether anyone is signed in.
export const authReady: Promise<void> = resolveSession(
  () => supabase.auth.getSession(),
  window.localStorage,
  () => navigator.onLine,
).then((session) => {
  currentSession = session
})

supabase.auth.onAuthStateChange((event, session) => {
  // A null session outside an explicit sign-out (e.g. a failed offline token
  // refresh) must not wipe the offline-tolerant session.
  if (!session && event !== 'SIGNED_OUT') return
  setSession(session)
})

export function getCurrentSession(): Session | null {
  return currentSession
}

export async function login(email: string, password: string): Promise<void> {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password })
  if (error) throw error
  setSession(data.session)
}

/** Signs out of Supabase only; local data and the upload outbox are untouched. */
export async function logout(): Promise<void> {
  await supabase.auth.signOut()
  setSession(null)
}

export function onAuthChange(cb: (s: Session | null) => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
