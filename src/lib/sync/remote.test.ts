import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createSupabaseRemote } from './remote'

type Res = { data: unknown; error: { message: string; code: string } | null; status: number }

// Minimal stand-in for the supabase-js query builder chain the remote uses.
function stubClient(handlers: {
  range?: (table: string, from: number, to: number) => Res
  upsert?: (table: string, row: Record<string, unknown>) => Res
  update?: (table: string, fields: Record<string, unknown>, id: string) => Res
}) {
  const ranges: [number, number][] = []
  const client = {
    from(table: string) {
      return {
        select(cols: string) {
          expect(cols).toBe('*')
          return {
            order(col: string) {
              expect(col).toBe('id')
              return {
                range(from: number, to: number) {
                  ranges.push([from, to])
                  return Promise.resolve(handlers.range!(table, from, to))
                },
              }
            },
          }
        },
        upsert(row: Record<string, unknown>) {
          return Promise.resolve(handlers.upsert!(table, row))
        },
        update(fields: Record<string, unknown>) {
          return {
            eq(col: string, id: string) {
              expect(col).toBe('id')
              return Promise.resolve(handlers.update!(table, fields, id))
            },
          }
        },
      }
    },
  }
  return { client: client as unknown as SupabaseClient, ranges }
}

const rows = (n: number, offset = 0) => Array.from({ length: n }, (_, i) => ({ id: `r${offset + i}` }))

describe('createSupabaseRemote', () => {
  it('fetchAll pages past the 1000-row limit until a short page', async () => {
    const { client, ranges } = stubClient({
      range: (_t, from) => ({ data: from === 0 ? rows(1000) : rows(5, 1000), error: null, status: 200 }),
    })

    const result = await createSupabaseRemote(client).fetchAll('restaurants')

    expect(result.error).toBeNull()
    expect(result.rows.length).toBe(1005)
    expect(ranges).toEqual([
      [0, 999],
      [1000, 1999],
    ])
  })

  it('put maps a Supabase error to a RemoteError keeping its code', async () => {
    const { client } = stubClient({
      upsert: () => ({ data: null, error: { message: 'duplicate key', code: '23505' }, status: 409 }),
    })

    const err = await createSupabaseRemote(client).put('restaurants', { id: 'a' })

    expect(err).toMatchObject({ message: 'duplicate key', code: '23505', status: 409 })
    expect(err?.network).toBeFalsy()
  })

  it('treats a status-0 response (fetch failed) as a network error', async () => {
    const { client } = stubClient({
      upsert: () => ({ data: null, error: { message: 'TypeError: Failed to fetch', code: '' }, status: 0 }),
    })

    const err = await createSupabaseRemote(client).put('restaurants', { id: 'a' })

    expect(err).toMatchObject({ network: true })
    expect(err?.code).toBeUndefined()
  })

  it('treats a thrown call as a network error', async () => {
    const { client } = stubClient({
      upsert: () => {
        throw new TypeError('Failed to fetch')
      },
    })

    const err = await createSupabaseRemote(client).put('restaurants', { id: 'a' })

    expect(err).toMatchObject({ network: true, message: 'Failed to fetch' })
  })

  it('returns null on success', async () => {
    const { client } = stubClient({ upsert: () => ({ data: null, error: null, status: 201 }) })
    expect(await createSupabaseRemote(client).put('restaurants', { id: 'a' })).toBeNull()
  })
})

// visits.wouldnt_go_back is smallint in Postgres (migration 0003) but a
// boolean locally; the remote converts at the wire.
describe('visits.wouldnt_go_back wire conversion', () => {
  const ok: Res = { data: null, error: null, status: 201 }

  it.each([
    [true, 1],
    [false, 0],
  ])('put sends wouldnt_go_back %s as %s', async (local, wire) => {
    const sent: Record<string, unknown>[] = []
    const { client } = stubClient({
      upsert: (_t, row) => {
        sent.push(row)
        return ok
      },
    })

    const row = { id: 'v', notes: 'n', wouldnt_go_back: local }
    await createSupabaseRemote(client).put('visits', row)

    expect(sent).toEqual([{ id: 'v', notes: 'n', wouldnt_go_back: wire }])
    // The caller's object (the outbox entry) is not mutated.
    expect(row.wouldnt_go_back).toBe(local)
  })

  it('patch sends wouldnt_go_back true as 1', async () => {
    const sent: [string, Record<string, unknown>, string][] = []
    const { client } = stubClient({
      update: (t, fields, id) => {
        sent.push([t, fields, id])
        return ok
      },
    })

    await createSupabaseRemote(client).patch('visits', 'v', { wouldnt_go_back: true, updated_at: 'x' })

    expect(sent).toEqual([['visits', { wouldnt_go_back: 1, updated_at: 'x' }, 'v']])
  })

  it('leaves other tables and visit patches without the column untouched', async () => {
    const upserts: Record<string, unknown>[] = []
    const updates: Record<string, unknown>[] = []
    const { client } = stubClient({
      upsert: (_t, row) => {
        upserts.push(row)
        return ok
      },
      update: (_t, fields) => {
        updates.push(fields)
        return ok
      },
    })
    const remote = createSupabaseRemote(client)

    await remote.put('restaurants', { id: 'r', wouldnt_go_back: true, name: 'R' })
    await remote.patch('visits', 'v', { updated_at: 'x', rating: 3 })

    expect(upserts).toEqual([{ id: 'r', wouldnt_go_back: true, name: 'R' }])
    expect(updates).toEqual([{ updated_at: 'x', rating: 3 }])
  })

  it('fetchAll turns downloaded 1/0 into true/false for visits only', async () => {
    const { client } = stubClient({
      range: (table) => ({
        data:
          table === 'visits'
            ? [
                { id: 'a', wouldnt_go_back: 1, notes: 'n' },
                { id: 'b', wouldnt_go_back: 0, notes: 'm' },
                { id: 'c', wouldnt_go_back: true },
              ]
            : [{ id: 'r', wouldnt_go_back: 1 }],
        error: null,
        status: 200,
      }),
    })
    const remote = createSupabaseRemote(client)

    expect((await remote.fetchAll('visits')).rows).toEqual([
      { id: 'a', wouldnt_go_back: true, notes: 'n' },
      { id: 'b', wouldnt_go_back: false, notes: 'm' },
      { id: 'c', wouldnt_go_back: true },
    ])
    expect((await remote.fetchAll('restaurants')).rows).toEqual([{ id: 'r', wouldnt_go_back: 1 }])
  })
})
