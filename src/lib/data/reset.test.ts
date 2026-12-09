import { beforeEach, describe, expect, it } from 'vitest'
import { db } from './db'
import { resetLocalData } from './reset'

const now = '2026-01-01T00:00:00Z'

async function seed() {
  await db.restaurants.put({ id: 'r1', name: 'A', status: 'want_to_try', created_at: now, updated_at: now } as never)
  await db.visits.put({ id: 'v1', restaurant_id: 'r1', visit_date: '2026-01-02', wouldnt_go_back: false, created_at: now, updated_at: now } as never)
  await db.tags.put({ id: 't1', label: 'x', restaurant_id: 'r1', visit_id: null, created_at: now })
  await db.review_links.put({ id: 'l1', restaurant_id: 'r1', label: 'y', url: 'https://x.test', created_at: now })
}

async function counts() {
  return [
    await db.restaurants.count(),
    await db.visits.count(),
    await db.tags.count(),
    await db.review_links.count(),
    await db.outbox.count(),
  ]
}

beforeEach(async () => {
  await Promise.all([
    db.restaurants.clear(),
    db.visits.clear(),
    db.tags.clear(),
    db.review_links.clear(),
    db.outbox.clear(),
  ])
})

describe('resetLocalData', () => {
  it('clears everything and returns reset when the outbox is empty', async () => {
    await seed()
    expect(await resetLocalData()).toBe('reset')
    expect(await counts()).toEqual([0, 0, 0, 0, 0])
  })

  it('is blocked, changing nothing, while an entry is pending', async () => {
    await seed()
    await db.outbox.add({ table: 'restaurants', op: 'patch', rowId: 'r1', fields: { name: 'B' }, state: 'pending', createdAt: now })
    expect(await resetLocalData()).toBe('blocked')
    expect(await counts()).toEqual([1, 1, 1, 1, 1])
  })

  it('is blocked while an entry is stuck', async () => {
    await seed()
    await db.outbox.add({ table: 'restaurants', op: 'put', rowId: 'r1', state: 'stuck', error: 'bad', createdAt: now })
    expect(await resetLocalData()).toBe('blocked')
    expect(await counts()).toEqual([1, 1, 1, 1, 1])
  })

  it('clears everything, outbox included, with force', async () => {
    await seed()
    await db.outbox.add({ table: 'restaurants', op: 'patch', rowId: 'r1', state: 'pending', createdAt: now })
    expect(await resetLocalData({ force: true })).toBe('reset')
    expect(await counts()).toEqual([0, 0, 0, 0, 0])
  })
})
