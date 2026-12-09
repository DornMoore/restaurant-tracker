import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './db'
import {
  addReviewLink,
  addTag,
  createRestaurant,
  deleteRestaurant,
  deleteVisit,
  logVisit,
  setWriteListener,
  updateRestaurant,
} from './repo'

const visitInput = {
  visit_date: '2026-01-02',
  items_ordered: 'noodles',
  rating: 4,
  notes: 'good',
  wouldnt_go_back: false,
}

async function outbox() {
  return db.outbox.orderBy('seq').toArray()
}

beforeEach(async () => {
  setWriteListener(null)
  vi.restoreAllMocks()
  await Promise.all([
    db.restaurants.clear(),
    db.visits.clear(),
    db.tags.clear(),
    db.review_links.clear(),
    db.outbox.clear(),
  ])
})

describe('createRestaurant', () => {
  it('stores the row and appends one put entry', async () => {
    const id = await createRestaurant({ name: 'Pho Place' })
    const row = await db.restaurants.get(id)
    expect(row?.status).toBe('want_to_try')
    expect(row?.created_at).toBe(row?.updated_at)
    expect(new Date(row!.created_at).toISOString()).toBe(row!.created_at)
    const entries = await outbox()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ op: 'put', table: 'restaurants', rowId: id, state: 'pending' })
    expect(entries[0].fields).toEqual(row)
  })
})

describe('updateRestaurant', () => {
  it('appends a patch with only changed fields plus updated_at', async () => {
    const id = await createRestaurant({ name: 'A' })
    await updateRestaurant(id, { phone: '1' })
    const entries = await outbox()
    expect(entries).toHaveLength(2)
    expect(entries[1]).toMatchObject({ op: 'patch', table: 'restaurants', rowId: id })
    expect(Object.keys(entries[1].fields!).sort()).toEqual(['phone', 'updated_at'])
    expect(entries[1].fields!.phone).toBe('1')
    expect((await db.restaurants.get(id))?.phone).toBe('1')
  })
})

describe('logVisit', () => {
  it('flips want_to_try to been_there', async () => {
    const rid = await createRestaurant({ name: 'A' })
    await db.outbox.clear()
    const vid = await logVisit(rid, visitInput)
    expect((await db.visits.get(vid))?.wouldnt_go_back).toBe(false)
    const entries = await outbox()
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ op: 'put', table: 'visits', rowId: vid })
    expect(entries[1]).toMatchObject({ op: 'patch', table: 'restaurants', rowId: rid })
    expect(entries[1].fields).toMatchObject({ status: 'been_there' })
    expect(Object.keys(entries[1].fields!).sort()).toEqual(['status', 'updated_at'])
    expect((await db.restaurants.get(rid))?.status).toBe('been_there')
  })

  it('only appends the visit put when already been_there', async () => {
    const rid = await createRestaurant({ name: 'A', status: 'been_there' })
    await db.outbox.clear()
    await logVisit(rid, visitInput)
    const entries = await outbox()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ op: 'put', table: 'visits' })
  })
})

describe('deletes', () => {
  it('deleteRestaurant cascades children before parents', async () => {
    const rid = await createRestaurant({ name: 'A' })
    const vid = await logVisit(rid, visitInput)
    const vtag = await addTag({ label: 'v', visitId: vid })
    const rtag = await addTag({ label: 'r', restaurantId: rid })
    const link = await addReviewLink({ restaurantId: rid, label: 'Yelp', url: 'https://y' })
    await db.outbox.clear()
    await deleteRestaurant(rid)
    for (const t of [db.restaurants, db.visits, db.tags, db.review_links]) {
      expect(await t.count()).toBe(0)
    }
    const entries = await outbox()
    expect(entries.map((e) => [e.op, e.table, e.rowId])).toEqual([
      ['delete', 'tags', vtag],
      ['delete', 'tags', rtag],
      ['delete', 'review_links', link],
      ['delete', 'visits', vid],
      ['delete', 'restaurants', rid],
    ])
  })

  it('deleteVisit deletes tags first, then the visit', async () => {
    const rid = await createRestaurant({ name: 'A' })
    const vid = await logVisit(rid, visitInput)
    const tag = await addTag({ label: 'v', visitId: vid })
    await db.outbox.clear()
    await deleteVisit(vid)
    const entries = await outbox()
    expect(entries.map((e) => [e.op, e.table, e.rowId])).toEqual([
      ['delete', 'tags', tag],
      ['delete', 'visits', vid],
    ])
    expect(await db.visits.count()).toBe(0)
  })
})

describe('atomicity and listener', () => {
  it('rolls back the row write when the outbox write throws', async () => {
    vi.spyOn(db.outbox, 'add').mockRejectedValue(new Error('boom'))
    await expect(createRestaurant({ name: 'A' })).rejects.toThrow()
    expect(await db.restaurants.count()).toBe(0)
  })

  it('fires the listener once per successful write, not after a failure', async () => {
    const fn = vi.fn()
    setWriteListener(fn)
    await createRestaurant({ name: 'A' })
    expect(fn).toHaveBeenCalledTimes(1)
    vi.spyOn(db.outbox, 'add').mockRejectedValue(new Error('boom'))
    await expect(createRestaurant({ name: 'B' })).rejects.toThrow()
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
