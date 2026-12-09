import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createSupabaseRemote } from './remote'

type Res = { data: unknown; error: { message: string; code: string } | null; status: number }

// Minimal stand-in for the supabase-js query builder chain the remote uses.
function stubClient(handlers: {
  range?: (table: string, from: number, to: number) => Res
  upsert?: (table: string, row: Record<string, unknown>) => Res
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
