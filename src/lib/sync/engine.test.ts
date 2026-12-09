import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../data/db'
import {
  addTag,
  createRestaurant,
  logVisit,
  setWriteListener,
  updateRestaurant,
  updateVisit,
} from '../data/repo'
import type { OutboxEntry, TableName } from '../data/types'
import { collectDependents, discardStuck, retryStuck, runSync } from './engine'
import type { Remote, RemoteError } from './remote'

type Op = 'put' | 'patch' | 'remove' | 'fetchAll'
type Call = { op: Op; table: TableName; id?: string }

// In-memory stand-in for Supabase. put = upsert (replace by id), patch
// updates an existing row only (like update().eq('id') matching 0 rows),
// remove deletes. `fail` decides per call whether to return an error;
// `beforeFetch` runs just before a table's rows are read.
function fakeRemote() {
  const tables: Record<TableName, Map<string, Record<string, unknown>>> = {
    restaurants: new Map(),
    visits: new Map(),
    tags: new Map(),
    review_links: new Map(),
  }
  const calls: Call[] = []
  const hooks: {
    fail?: (call: Call) => RemoteError | undefined
    beforeFetch?: (table: TableName) => Promise<void>
  } = {}
  const remote: Remote = {
    async put(table, row) {
      const call = { op: 'put' as const, table, id: row.id as string }
      calls.push(call)
      const err = hooks.fail?.(call)
      if (err) return err
      tables[table].set(row.id as string, { ...row })
      return null
    },
    async patch(table, id, fields) {
      const call = { op: 'patch' as const, table, id }
      calls.push(call)
      const err = hooks.fail?.(call)
      if (err) return err
      const existing = tables[table].get(id)
      if (existing) tables[table].set(id, { ...existing, ...fields })
      return null
    },
    async remove(table, id) {
      const call = { op: 'remove' as const, table, id }
      calls.push(call)
      const err = hooks.fail?.(call)
      if (err) return err
      tables[table].delete(id)
      return null
    },
    async fetchAll(table) {
      const call = { op: 'fetchAll' as const, table }
      calls.push(call)
      await hooks.beforeFetch?.(table)
      const err = hooks.fail?.(call)
      if (err) return { rows: [], error: err }
      return { rows: [...tables[table].values()].map((r) => ({ ...r })), error: null }
    },
  }
  return { remote, tables, calls, hooks }
}

const visitInput = {
  visit_date: '2026-01-02',
  items_ordered: 'noodles',
  rating: 4,
  notes: 'good',
  wouldnt_go_back: false,
}

const outbox = () => db.outbox.orderBy('seq').toArray()

beforeEach(async () => {
  setWriteListener(null)
  await Promise.all([
    db.restaurants.clear(),
    db.visits.clear(),
    db.tags.clear(),
    db.review_links.clear(),
    db.outbox.clear(),
  ])
})

describe('runSync upload', () => {
  it('uploads in seq order, parents before children, and empties the outbox', async () => {
    const f = fakeRemote()
    const r = await createRestaurant({ name: 'R' })
    const v = await logVisit(r, visitInput)
    const t = await addTag({ label: 'spicy', visitId: v })

    expect(await runSync(f.remote)).toBe('synced')

    const puts = f.calls.filter((c) => c.op === 'put')
    expect(puts.map((c) => [c.table, c.id])).toEqual([
      ['restaurants', r],
      ['visits', v],
      ['tags', t],
    ])
    expect(await outbox()).toEqual([])
    expect(f.tables.restaurants.get(r)?.status).toBe('been_there')
    expect(f.tables.visits.has(v)).toBe(true)
    expect(f.tables.tags.has(t)).toBe(true)
  })

  it('is replay-safe: a put sent again after success leaves one remote row', async () => {
    const f = fakeRemote()
    const r = await createRestaurant({ name: 'R' })
    const [entry] = await outbox()

    expect(await runSync(f.remote)).toBe('synced')
    // Simulate: the remote accepted the put, but the app died before the
    // entry was removed, so it is still queued on the next run.
    const { seq: _seq, ...rest } = entry
    await db.outbox.add(rest as OutboxEntry)

    expect(await runSync(f.remote)).toBe('synced')
    expect(f.tables.restaurants.size).toBe(1)
    expect(f.tables.restaurants.get(r)?.name).toBe('R')
    expect(await outbox()).toEqual([])
  })

  it.each([
    [{ message: 'server error', status: 500 }, 'retry-later'],
    [{ message: 'Failed to fetch', network: true }, 'offline'],
    [{ message: 'JWT expired', status: 401 }, 'needs-signin'],
    [{ message: 'forbidden', status: 403 }, 'needs-signin'],
  ] as const)(
    'a temporary error %o on the 2nd entry stops the run with %s and skips download',
    async (error, expected) => {
      const f = fakeRemote()
      const a = await createRestaurant({ name: 'A' })
      const b = await createRestaurant({ name: 'B' })
      const c = await createRestaurant({ name: 'C' })
      f.hooks.fail = (call) => (call.op === 'put' && call.id === b ? { ...error } : undefined)

      expect(await runSync(f.remote)).toBe(expected)

      const left = await outbox()
      expect(left.map((e) => [e.rowId, e.state])).toEqual([
        [b, 'pending'],
        [c, 'pending'],
      ])
      expect(f.tables.restaurants.has(a)).toBe(true)
      expect(f.calls.some((call) => call.op === 'fetchAll')).toBe(false)
    },
  )

  it('a thrown remote call is temporary: nothing is removed or marked stuck', async () => {
    const f = fakeRemote()
    await createRestaurant({ name: 'A' })
    f.remote.put = async () => {
      throw new Error('kaboom')
    }

    expect(await runSync(f.remote)).toBe('retry-later')
    expect((await outbox()).map((e) => e.state)).toEqual(['pending'])
  })
})

describe('runSync permanent errors', () => {
  async function seedStuckVisit() {
    const f = fakeRemote()
    const r = await createRestaurant({ name: 'R' })
    const u = await createRestaurant({ name: 'U' })
    expect(await runSync(f.remote)).toBe('synced')

    const v = await logVisit(r, visitInput)
    const t = await addTag({ label: 'spicy', visitId: v })
    await updateRestaurant(u, { name: 'U2' })
    f.hooks.fail = (call) =>
      call.op === 'put' && call.table === 'visits' && call.id === v
        ? { message: 'violates foreign key constraint', code: '23503', status: 409 }
        : undefined
    return { f, r, u, v, t }
  }

  it('marks the entry and its dependents stuck and keeps uploading unrelated entries', async () => {
    const { f, u, v, t } = await seedStuckVisit()

    expect(await runSync(f.remote)).toBe('synced')

    const left = await outbox()
    expect(left.map((e) => [e.table, e.rowId, e.state])).toEqual([
      ['visits', v, 'stuck'],
      ['tags', t, 'stuck'],
    ])
    expect(left[0].error).toBe('violates foreign key constraint')
    expect(left[1].error).toBeTruthy()
    // The tag put was never sent; the unrelated restaurant patch was.
    expect(f.calls.some((c) => c.op === 'put' && c.id === t)).toBe(false)
    expect(f.tables.restaurants.get(u)?.name).toBe('U2')
  })

  it('download does not delete local rows that have stuck entries', async () => {
    const { f, v, t } = await seedStuckVisit()

    await runSync(f.remote)

    expect(f.tables.visits.has(v)).toBe(false)
    expect(f.tables.tags.has(t)).toBe(false)
    expect(await db.visits.get(v)).toBeDefined()
    expect(await db.tags.get(t)).toBeDefined()
  })

  it('holds back a later edit to a stuck row instead of sending it', async () => {
    const { f, r, v } = await seedStuckVisit()
    await runSync(f.remote)

    f.hooks.fail = undefined
    await updateVisit(v, { notes: 'edited' })
    await createRestaurant({ name: 'unrelated' })

    expect(await runSync(f.remote)).toBe('synced')
    const left = await outbox()
    expect(left.every((e) => e.state === 'stuck')).toBe(true)
    expect(left.some((e) => e.op === 'patch' && e.rowId === v)).toBe(true)
    expect(f.calls.some((c) => c.op === 'patch' && c.id === v)).toBe(false)
    expect(f.tables.restaurants.has(r)).toBe(true)
  })
})

describe('runSync download', () => {
  it('applies remote rows, keeps pending local edits, deletes rows gone remotely', async () => {
    const f = fakeRemote()
    const ts = '2026-01-01T00:00:00.000Z'
    const base = {
      cuisine: null,
      price_tier: null,
      status: 'want_to_try' as const,
      latitude: null,
      longitude: null,
      location_label: null,
      mapbox_id: null,
      website: null,
      phone: null,
      description: null,
      yelp_url: null,
      tripadvisor_url: null,
      photo_url: null,
      created_at: ts,
      updated_at: ts,
    }
    // Present locally and remotely; edited locally while the download runs.
    await db.restaurants.put({ ...base, id: 'edited', name: 'old' })
    f.tables.restaurants.set('edited', { ...base, id: 'edited', name: 'remote' })
    // Only remote: should arrive.
    f.tables.restaurants.set('new', { ...base, id: 'new', name: 'New' })
    // Only local, no outbox entry: deleted remotely, should go.
    await db.restaurants.put({ ...base, id: 'gone', name: 'Gone' })

    let created = ''
    f.hooks.beforeFetch = async (table) => {
      if (table !== 'restaurants') return
      await updateRestaurant('edited', { name: 'local' })
      created = await createRestaurant({ name: 'Just made' })
    }

    expect(await runSync(f.remote)).toBe('synced')

    expect((await db.restaurants.get('new'))?.name).toBe('New')
    expect((await db.restaurants.get('edited'))?.name).toBe('local')
    expect(await db.restaurants.get('gone')).toBeUndefined()
    // Pending put, missing remotely: kept.
    expect((await db.restaurants.get(created))?.name).toBe('Just made')
  })

  it('a download error changes nothing locally', async () => {
    const f = fakeRemote()
    await db.restaurants.put({
      id: 'local',
      name: 'Local',
      cuisine: null,
      price_tier: null,
      status: 'want_to_try',
      latitude: null,
      longitude: null,
      location_label: null,
      mapbox_id: null,
      website: null,
      phone: null,
      description: null,
      yelp_url: null,
      tripadvisor_url: null,
      photo_url: null,
      created_at: 'x',
      updated_at: 'x',
    })
    f.hooks.fail = (call) =>
      call.op === 'fetchAll' && call.table === 'tags' ? { message: 'Failed to fetch', network: true } : undefined

    expect(await runSync(f.remote)).toBe('offline')
    expect(await db.restaurants.get('local')).toBeDefined()
  })

  it('two concurrent runs share one sync', async () => {
    const f = fakeRemote()
    await createRestaurant({ name: 'R' })

    const [a, b] = await Promise.all([runSync(f.remote), runSync(f.remote)])

    expect([a, b]).toEqual(['synced', 'synced'])
    expect(f.calls.filter((c) => c.op === 'fetchAll' && c.table === 'restaurants')).toHaveLength(1)
    expect(f.calls.filter((c) => c.op === 'put')).toHaveLength(1)
  })
})

describe('collectDependents', () => {
  it('returns the transitive set restaurant -> visit -> tag', () => {
    const at = '2026-01-01T00:00:00.000Z'
    const e = (entry: Omit<OutboxEntry, 'state' | 'createdAt'>): OutboxEntry => ({
      ...entry,
      state: 'pending',
      createdAt: at,
    })
    const entries = [
      e({ seq: 1, table: 'restaurants', op: 'put', rowId: 'R', fields: { id: 'R' } }),
      e({ seq: 2, table: 'visits', op: 'put', rowId: 'V', fields: { id: 'V', restaurant_id: 'R' } }),
      e({ seq: 3, table: 'tags', op: 'put', rowId: 'T', fields: { id: 'T', visit_id: 'V' } }),
      e({ seq: 4, table: 'review_links', op: 'put', rowId: 'L', fields: { id: 'L', restaurant_id: 'R' } }),
      e({ seq: 5, table: 'restaurants', op: 'put', rowId: 'U', fields: { id: 'U' } }),
      e({ seq: 6, table: 'visits', op: 'delete', rowId: 'W' }),
    ]

    expect(collectDependents(entries, ['R'])).toEqual(new Set(['R', 'V', 'T', 'L']))
    expect(collectDependents(entries, ['V'])).toEqual(new Set(['V', 'T']))
  })
})

describe('retryStuck / discardStuck', () => {
  async function seed() {
    const f = fakeRemote()
    const r = await createRestaurant({ name: 'R' })
    const u = await createRestaurant({ name: 'U' })
    expect(await runSync(f.remote)).toBe('synced')

    const v = await logVisit(r, visitInput)
    const t = await addTag({ label: 'spicy', visitId: v })
    await updateRestaurant(u, { name: 'bad' })
    f.hooks.fail = (call) => {
      if (call.op === 'put' && call.table === 'visits' && call.id === v)
        return { message: 'fk', code: '23503' }
      if (call.op === 'patch' && call.table === 'restaurants' && call.id === u)
        return { message: 'bad value', code: '22P02' }
      return undefined
    }
    expect(await runSync(f.remote)).toBe('synced')
    const entries = await outbox()
    const seqOf = (rowId: string) => entries.find((e) => e.rowId === rowId)!.seq!
    return { f, r, u, v, t, seqOf }
  }

  it('retryStuck returns the entry and its dependents to pending', async () => {
    const { v, t, u, seqOf } = await seed()

    await retryStuck(seqOf(v))

    const left = await outbox()
    const byRow = (id: string) => left.find((e) => e.rowId === id)!
    expect(byRow(v).state).toBe('pending')
    expect(byRow(v).error).toBeUndefined()
    expect(byRow(t).state).toBe('pending')
    expect(byRow(u).state).toBe('stuck')
  })

  it('retryStuck then a sync uploads once the cause is fixed', async () => {
    const { f, v, t, u, seqOf } = await seed()
    f.hooks.fail = undefined

    await retryStuck(seqOf(v))
    expect(await runSync(f.remote)).toBe('synced')

    expect(f.tables.visits.has(v)).toBe(true)
    expect(f.tables.tags.has(t)).toBe(true)
    expect((await outbox()).map((e) => e.rowId)).toEqual([u])
  })

  it('discardStuck removes a stuck put and its dependents and their local rows', async () => {
    const { v, t, u, seqOf } = await seed()

    await discardStuck(seqOf(v))

    expect((await outbox()).map((e) => e.rowId)).toEqual([u])
    expect(await db.visits.get(v)).toBeUndefined()
    expect(await db.tags.get(t)).toBeUndefined()
  })

  it('discardStuck on a patch lets the next sync restore the remote version', async () => {
    const { f, u, seqOf } = await seed()
    expect((await db.restaurants.get(u))?.name).toBe('bad')

    await discardStuck(seqOf(u))
    expect(await runSync(f.remote)).toBe('synced')

    expect((await db.restaurants.get(u))?.name).toBe('U')
  })
})
