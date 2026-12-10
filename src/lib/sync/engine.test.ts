import { beforeEach, describe, expect, it, vi } from 'vitest'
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
import {
  collectDependents,
  discardStuck,
  getLastSyncError,
  retryStuck,
  runSync,
  setStuckChangeListener,
} from './engine'
import type { Remote, RemoteError } from './remote'

type Op = 'put' | 'patch' | 'remove' | 'fetchAll'
type Call = { op: Op; table: TableName; id?: string; fields?: Record<string, unknown> }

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
      const call = { op: 'patch' as const, table, id, fields }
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
  setStuckChangeListener(null)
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

describe('stuck patch/delete roots (fix round 1)', () => {
  // R exists remotely; a patch to it fails permanently and goes stuck.
  async function seedStuckPatch() {
    const f = fakeRemote()
    const r = await createRestaurant({ name: 'R' })
    expect(await runSync(f.remote)).toBe('synced')
    f.hooks.fail = (call) =>
      call.op === 'patch' && call.id === r && call.fields?.name === 'bad'
        ? { message: 'bad value', code: '22P02' }
        : undefined
    await updateRestaurant(r, { name: 'bad' })
    expect(await runSync(f.remote)).toBe('synced')
    const [root] = await outbox()
    expect(root.state).toBe('stuck')
    return { f, r, rootSeq: root.seq! }
  }

  it('does not hold back a visit logged on a row whose stuck root is a patch', async () => {
    const { f, r, rootSeq } = await seedStuckPatch()

    const v = await logVisit(r, visitInput)
    const t = await addTag({ label: 'spicy', visitId: v })
    expect(await runSync(f.remote)).toBe('synced')

    expect(f.tables.visits.has(v)).toBe(true)
    expect(f.tables.tags.has(t)).toBe(true)
    // Only the root and the later same-row status patch remain.
    const left = await outbox()
    expect(left.map((e) => [e.seq === rootSeq, e.table, e.op, e.state])).toEqual([
      [true, 'restaurants', 'patch', 'stuck'],
      [false, 'restaurants', 'patch', 'stuck'],
    ])
  })

  it('discarding a stuck patch keeps held-back work and uploads it next sync', async () => {
    const { f, r, rootSeq } = await seedStuckPatch()
    const v = await logVisit(r, visitInput)
    await runSync(f.remote)

    await discardStuck(rootSeq)

    const left = await outbox()
    expect(left.map((e) => [e.op, e.state, e.error])).toEqual([['patch', 'pending', undefined]])
    expect(await db.visits.get(v)).toBeDefined()

    expect(await runSync(f.remote)).toBe('synced')
    expect(await outbox()).toEqual([])
    expect(await db.visits.get(v)).toBeDefined()
    expect(f.tables.visits.has(v)).toBe(true)
    expect(f.tables.restaurants.get(r)?.status).toBe('been_there')
    expect((await db.restaurants.get(r))?.name).toBe('R')
  })

  it('discarding a stuck patch keeps a corrective edit to the same row', async () => {
    const { f, r, rootSeq } = await seedStuckPatch()
    await updateRestaurant(r, { name: 'Fixed' })
    await runSync(f.remote)
    expect((await outbox()).map((e) => e.state)).toEqual(['stuck', 'stuck'])

    await discardStuck(rootSeq)
    expect(await runSync(f.remote)).toBe('synced')

    expect(f.tables.restaurants.get(r)?.name).toBe('Fixed')
    expect((await db.restaurants.get(r))?.name).toBe('Fixed')
  })

  it('retryStuck on a patch root resets it and the entries it held back', async () => {
    const { f, r, rootSeq } = await seedStuckPatch()
    await updateRestaurant(r, { name: 'Fixed' })
    await runSync(f.remote)
    f.hooks.fail = undefined

    await retryStuck(rootSeq)
    expect((await outbox()).map((e) => e.state)).toEqual(['pending', 'pending'])
    expect(await runSync(f.remote)).toBe('synced')
    expect(f.tables.restaurants.get(r)?.name).toBe('Fixed')
  })
})

describe('retry/discard guards and notifications', () => {
  it('discardStuck and retryStuck do nothing to a pending entry', async () => {
    const r = await createRestaurant({ name: 'R' })
    const [entry] = await outbox()

    await discardStuck(entry.seq!)
    await retryStuck(entry.seq!)

    expect((await outbox()).map((e) => [e.rowId, e.state])).toEqual([[r, 'pending']])
    expect(await db.restaurants.get(r)).toBeDefined()
  })

  it('notifies the stuck-change listener after retry and discard', async () => {
    const f = fakeRemote()
    await createRestaurant({ name: 'R' })
    f.hooks.fail = (call) => (call.op === 'put' ? { message: 'nope', code: '23503' } : undefined)
    await runSync(f.remote)
    const [entry] = await outbox()
    const listener = vi.fn()
    setStuckChangeListener(listener)

    await retryStuck(entry.seq!)
    expect(listener).toHaveBeenCalledTimes(1)
    await runSync(f.remote)
    await discardStuck(entry.seq!)
    expect(listener).toHaveBeenCalledTimes(2)
  })
})

describe('sign-in errors and stopping mid-upload (final fix I1)', () => {
  it.each([
    [{ message: 'permission denied for table restaurants', code: '42501', status: 401 }],
    [{ message: 'permission denied for table restaurants', code: '42501' }],
    [{ message: 'JWT expired', code: 'PGRST301', status: 401 }],
  ] as const)('%o yields needs-signin and marks nothing stuck', async (error) => {
    const f = fakeRemote()
    const a = await createRestaurant({ name: 'A' })
    const v = await logVisit(a, visitInput)
    f.hooks.fail = (call) => (call.op === 'fetchAll' ? undefined : { ...error })

    expect(await runSync(f.remote)).toBe('needs-signin')

    const left = await outbox()
    expect(left.map((e) => e.state)).toEqual(['pending', 'pending', 'pending'])
    expect(left.map((e) => e.rowId)).toEqual([a, v, a])
    expect(f.calls.filter((c) => c.op !== 'fetchAll')).toHaveLength(1)
  })

  it('a 42501 on download also yields needs-signin, with or without a 401 status', async () => {
    const f = fakeRemote()
    f.hooks.fail = (call) => (call.op === 'fetchAll' ? { message: 'denied', code: '42501', status: 401 } : undefined)
    expect(await runSync(f.remote)).toBe('needs-signin')
    f.hooks.fail = (call) => (call.op === 'fetchAll' ? { message: 'denied', code: '42501' } : undefined)
    expect(await runSync(f.remote)).toBe('needs-signin')
  })

  it('a genuine 23503 is still permanent and goes stuck', async () => {
    const f = fakeRemote()
    await createRestaurant({ name: 'A' })
    f.hooks.fail = (call) => (call.op === 'put' ? { message: 'fk', code: '23503', status: 409 } : undefined)

    expect(await runSync(f.remote)).toBe('synced')
    expect((await outbox()).map((e) => e.state)).toEqual(['stuck'])
  })

  it('stops between entries once shouldContinue is false, leaving the rest pending', async () => {
    const f = fakeRemote()
    const a = await createRestaurant({ name: 'A' })
    const b = await createRestaurant({ name: 'B' })
    const c = await createRestaurant({ name: 'C' })
    let go = true
    const put = f.remote.put
    f.remote.put = async (table, row) => {
      const res = await put(table, row)
      go = false // signed out while the first request was in flight
      return res
    }

    const result = await runSync(f.remote, { shouldContinue: () => go })

    expect(result).not.toBe('synced')
    expect(f.tables.restaurants.has(a)).toBe(true)
    const left = await outbox()
    expect(left.map((e) => [e.rowId, e.state])).toEqual([
      [b, 'pending'],
      [c, 'pending'],
    ])
    expect(f.calls.some((call) => call.op === 'fetchAll')).toBe(false)
  })

  it('a run with a different shouldContinue does not join a run that is stopping', async () => {
    const f = fakeRemote()
    await createRestaurant({ name: 'A' })
    await createRestaurant({ name: 'B' })
    let oldGo = true
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const put = f.remote.put
    f.remote.put = async (table, row) => {
      await gate
      return put(table, row)
    }

    const old = runSync(f.remote, { shouldContinue: () => oldGo })
    oldGo = false
    const fresh = runSync(f.remote, { shouldContinue: () => true })
    release()

    expect(await old).not.toBe('synced')
    expect(await fresh).toBe('synced')
    expect(await outbox()).toEqual([])
  })
})

describe('getLastSyncError', () => {
  it('keeps the message of a temporary error, including a thrown call, and clears on success', async () => {
    const f = fakeRemote()
    await createRestaurant({ name: 'R' })
    f.hooks.fail = () => ({ message: 'server error', status: 500 })
    expect(await runSync(f.remote)).toBe('retry-later')
    expect(getLastSyncError()).toBe('server error')

    f.hooks.fail = undefined
    const put = f.remote.put
    f.remote.put = async () => {
      throw new Error('kaboom')
    }
    expect(await runSync(f.remote)).toBe('retry-later')
    expect(getLastSyncError()).toBe('kaboom')

    f.remote.put = put
    expect(await runSync(f.remote)).toBe('synced')
    expect(getLastSyncError()).toBeNull()
  })
})
