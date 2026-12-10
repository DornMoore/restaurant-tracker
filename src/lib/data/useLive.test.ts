import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './db'
import { createRestaurant } from './repo'
import { useLive } from './useLive'

beforeEach(async () => {
  await Promise.all([db.restaurants.clear(), db.outbox.clear()])
})

describe('useLive', () => {
  it('starts with initial and updates on table change', async () => {
    const data = useLive(() => db.restaurants.toArray(), [] as unknown[])
    expect(data.value).toEqual([])
    await createRestaurant({ name: 'A' })
    await vi.waitFor(() => expect(data.value).toHaveLength(1))
  })
})
