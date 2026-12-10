import type { Table } from 'dexie'
import { db } from './db'
import type {
  OutboxEntry,
  RestaurantRecord,
  ReviewLinkRecord,
  TableName,
  TagRecord,
  VisitRecord,
} from './types'

export type NewRestaurant = Partial<Omit<RestaurantRecord, 'id' | 'created_at' | 'updated_at'>> & {
  name: string
}

let writeListener: (() => void) | null = null

export function setWriteListener(fn: (() => void) | null): void {
  writeListener = fn
}

const now = () => new Date().toISOString()

type OutboxInput = Omit<OutboxEntry, 'seq' | 'state' | 'createdAt'>

function enqueue(entry: OutboxInput): Promise<number> {
  return db.outbox.add({ ...entry, state: 'pending', createdAt: now() })
}

// Runs fn in one rw transaction over the given tables plus outbox, then
// notifies the write listener only after a successful commit.
async function write<T>(
  tables: ('restaurants' | 'visits' | 'tags' | 'review_links')[],
  fn: () => Promise<T>,
): Promise<T> {
  const result = await db.transaction('rw', [...tables.map((t) => db[t]), db.outbox], fn)
  writeListener?.()
  return result
}

/**
 * Field-level edit: inside one transaction, compare each supplied field with
 * the current local row and write and queue only the ones that differ, so a
 * form save never re-sends unchanged fields over another device's edit to
 * them. `stamp` adds updated_at (restaurants and visits have one). Nothing
 * changed, or the row no longer exists locally: no write, no outbox entry,
 * no listener call.
 */
async function updateRow(
  name: 'restaurants' | 'visits' | 'tags' | 'review_links',
  id: string,
  fields: Record<string, unknown>,
  stamp: boolean,
): Promise<void> {
  const table = db[name] as unknown as Table<Record<string, unknown>, string>
  const changed = await db.transaction('rw', [table, db.outbox], async () => {
    const current = await table.get(id)
    if (!current) return false
    const changes: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'updated_at' || value === undefined) continue
      if (current[key] !== value) changes[key] = value
    }
    if (Object.keys(changes).length === 0) return false
    if (stamp) changes.updated_at = now()
    await table.update(id, changes)
    await patch(name, id, changes)
    return true
  })
  if (changed) writeListener?.()
}

const put = (table: TableName, row: { id: string }) =>
  enqueue({ table, op: 'put', rowId: row.id, fields: { ...row } })
const patch = (table: TableName, rowId: string, fields: Record<string, unknown>) =>
  enqueue({ table, op: 'patch', rowId, fields })
const del = (table: TableName, rowId: string) => enqueue({ table, op: 'delete', rowId })

export async function createRestaurant(input: NewRestaurant): Promise<string> {
  const ts = now()
  const row: RestaurantRecord = {
    cuisine: null,
    price_tier: null,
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
    ...input,
    status: input.status ?? 'want_to_try',
    id: crypto.randomUUID(),
    created_at: ts,
    updated_at: ts,
  }
  await write(['restaurants'], async () => {
    await db.restaurants.add(row)
    await put('restaurants', row)
  })
  return row.id
}

export async function updateRestaurant(
  id: string,
  fields: Partial<Omit<RestaurantRecord, 'id' | 'created_at'>>,
): Promise<void> {
  await updateRow('restaurants', id, fields, true)
}

export async function deleteRestaurant(id: string): Promise<void> {
  await write(['restaurants', 'visits', 'tags', 'review_links'], async () => {
    const visits = await db.visits.where('restaurant_id').equals(id).toArray()
    for (const v of visits) {
      const tags = await db.tags.where('visit_id').equals(v.id).toArray()
      for (const t of tags) {
        await db.tags.delete(t.id)
        await del('tags', t.id)
      }
    }
    const rTags = await db.tags.where('restaurant_id').equals(id).toArray()
    for (const t of rTags) {
      await db.tags.delete(t.id)
      await del('tags', t.id)
    }
    const links = await db.review_links.where('restaurant_id').equals(id).toArray()
    for (const l of links) {
      await db.review_links.delete(l.id)
      await del('review_links', l.id)
    }
    for (const v of visits) {
      await db.visits.delete(v.id)
      await del('visits', v.id)
    }
    await db.restaurants.delete(id)
    await del('restaurants', id)
  })
}

export async function logVisit(
  restaurantId: string,
  input: {
    visit_date: string
    items_ordered: string
    rating: number | null
    notes: string
    wouldnt_go_back: boolean
  },
): Promise<string> {
  const ts = now()
  const row: VisitRecord = {
    ...input,
    id: crypto.randomUUID(),
    restaurant_id: restaurantId,
    created_at: ts,
    updated_at: ts,
  }
  await write(['visits', 'restaurants'], async () => {
    await db.visits.add(row)
    await put('visits', row)
    const restaurant = await db.restaurants.get(restaurantId)
    if (restaurant && restaurant.status === 'want_to_try') {
      const changes = { status: 'been_there' as const, updated_at: ts }
      await db.restaurants.update(restaurantId, changes)
      await patch('restaurants', restaurantId, changes)
    }
  })
  return row.id
}

export async function updateVisit(
  id: string,
  fields: Partial<Omit<VisitRecord, 'id' | 'created_at' | 'restaurant_id'>>,
): Promise<void> {
  await updateRow('visits', id, fields, true)
}

export async function deleteVisit(id: string): Promise<void> {
  await write(['visits', 'tags'], async () => {
    const tags = await db.tags.where('visit_id').equals(id).toArray()
    for (const t of tags) {
      await db.tags.delete(t.id)
      await del('tags', t.id)
    }
    await db.visits.delete(id)
    await del('visits', id)
  })
}

export async function addTag(input: {
  label: string
  restaurantId?: string
  visitId?: string
}): Promise<string> {
  const row: TagRecord = {
    id: crypto.randomUUID(),
    label: input.label,
    restaurant_id: input.restaurantId ?? null,
    visit_id: input.visitId ?? null,
    created_at: now(),
  }
  await write(['tags'], async () => {
    await db.tags.add(row)
    await put('tags', row)
  })
  return row.id
}

export async function updateTag(id: string, fields: { label: string }): Promise<void> {
  await updateRow('tags', id, { label: fields.label }, false)
}

export async function deleteTag(id: string): Promise<void> {
  await write(['tags'], async () => {
    await db.tags.delete(id)
    await del('tags', id)
  })
}

export async function addReviewLink(input: {
  restaurantId: string
  label: string
  url: string
}): Promise<string> {
  const row: ReviewLinkRecord = {
    id: crypto.randomUUID(),
    restaurant_id: input.restaurantId,
    label: input.label,
    url: input.url,
    created_at: now(),
  }
  await write(['review_links'], async () => {
    await db.review_links.add(row)
    await put('review_links', row)
  })
  return row.id
}

export async function updateReviewLink(
  id: string,
  fields: { label: string; url: string },
): Promise<void> {
  await updateRow('review_links', id, { label: fields.label, url: fields.url }, false)
}

export async function deleteReviewLink(id: string): Promise<void> {
  await write(['review_links'], async () => {
    await db.review_links.delete(id)
    await del('review_links', id)
  })
}
