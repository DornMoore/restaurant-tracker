import type { SupabaseClient } from '@supabase/supabase-js'
import type { TableName } from '../data/types'

// What the sync engine needs from the server. Kept narrow so the engine can
// be tested against an in-memory fake; createSupabaseRemote is the real one.

export type RemoteError = { message: string; code?: string; status?: number; network?: boolean }

export type Remote = {
  put(table: TableName, row: Record<string, unknown>): Promise<RemoteError | null>
  patch(table: TableName, id: string, fields: Record<string, unknown>): Promise<RemoteError | null>
  remove(table: TableName, id: string): Promise<RemoteError | null>
  fetchAll(table: TableName): Promise<{ rows: Record<string, unknown>[]; error: RemoteError | null }>
}

type PgResult = {
  data?: unknown
  error: { message: string; code?: string } | null
  status?: number
}

// postgrest-js does not throw when fetch fails: it returns an error with
// status 0. Treat that, and anything thrown, as a network error.
function toRemoteError(res: PgResult): RemoteError | null {
  if (!res.error) return null
  return {
    message: res.error.message,
    code: res.error.code || undefined,
    status: res.status,
    network: res.status === 0,
  }
}

function thrown(ex: unknown): RemoteError {
  return { message: ex instanceof Error ? ex.message : String(ex), network: true }
}

async function call(run: () => PromiseLike<PgResult>): Promise<RemoteError | null> {
  try {
    return toRemoteError(await run())
  } catch (ex) {
    return thrown(ex)
  }
}

export function createSupabaseRemote(client: SupabaseClient, opts: { pageSize?: number } = {}): Remote {
  const pageSize = opts.pageSize ?? 1000

  return {
    put: (table, row) => call(() => client.from(table).upsert(row)),
    patch: (table, id, fields) => call(() => client.from(table).update(fields).eq('id', id)),
    remove: (table, id) => call(() => client.from(table).delete().eq('id', id)),

    // Supabase caps a response at 1000 rows, so page by id until a short page.
    async fetchAll(table) {
      const rows: Record<string, unknown>[] = []
      for (let from = 0; ; from += pageSize) {
        let res: PgResult
        try {
          res = await client
            .from(table)
            .select('*')
            .order('id')
            .range(from, from + pageSize - 1)
        } catch (ex) {
          return { rows: [], error: thrown(ex) }
        }
        const error = toRemoteError(res)
        if (error) return { rows: [], error }
        const page = (res.data ?? []) as Record<string, unknown>[]
        rows.push(...page)
        if (page.length < pageSize) return { rows, error: null }
      }
    },
  }
}
