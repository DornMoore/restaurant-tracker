import { describe, expect, it } from 'vitest'
import {
  buildListRows,
  buildTagLinks,
  distinctTagLabels,
  searchExistingRestaurants,
} from './listRows'
import type { RestaurantRecord, TagRecord, VisitRecord } from './types'

function rest(id: string, over: Partial<RestaurantRecord> = {}): RestaurantRecord {
  return {
    id,
    name: id,
    cuisine: null,
    price_tier: null,
    status: 'been_there',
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
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...over,
  }
}

function visit(id: string, restaurant_id: string, over: Partial<VisitRecord> = {}): VisitRecord {
  return {
    id,
    restaurant_id,
    visit_date: '2026-01-01',
    items_ordered: null,
    rating: null,
    notes: null,
    wouldnt_go_back: false,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...over,
  }
}

function tag(id: string, label: string, over: Partial<TagRecord> = {}): TagRecord {
  return { id, label, restaurant_id: null, visit_id: null, created_at: '2026-01-01T00:00:00Z', ...over }
}

describe('buildListRows aggregates', () => {
  it('computes avg rating, count, last date', () => {
    const rows = buildListRows(
      [rest('a')],
      [
        visit('v1', 'a', { rating: 4, visit_date: '2026-01-01' }),
        visit('v2', 'a', { rating: 2, visit_date: '2026-03-01' }),
        visit('v3', 'a', { rating: null, visit_date: '2026-02-01' }),
      ],
      null,
    )
    expect(rows[0].avg_rating).toBe(3)
    expect(rows[0].visit_count).toBe(3)
    expect(rows[0].last_visit_date).toBe('2026-03-01')
  })

  it('has nulls and zero when no visits or ratings', () => {
    const rows = buildListRows([rest('a'), rest('b')], [visit('v', 'b')], null)
    const a = rows.find((r) => r.id === 'a')!
    const b = rows.find((r) => r.id === 'b')!
    expect(a).toMatchObject({ avg_rating: null, last_visit_date: null, visit_count: 0, last_wouldnt_go_back: null })
    expect(b.avg_rating).toBeNull()
    expect(b.visit_count).toBe(1)
  })

  it('takes wouldnt_go_back from latest visit, ties by created_at', () => {
    const rows = buildListRows(
      [rest('a')],
      [
        visit('v1', 'a', { visit_date: '2026-01-01', wouldnt_go_back: true, created_at: '2026-01-01T09:00:00Z' }),
        visit('v2', 'a', { visit_date: '2026-02-01', wouldnt_go_back: false, created_at: '2026-02-01T09:00:00Z' }),
        visit('v3', 'a', { visit_date: '2026-02-01', wouldnt_go_back: true, created_at: '2026-02-01T10:00:00Z' }),
      ],
      null,
    )
    expect(rows[0].last_wouldnt_go_back).toBe(true)
  })
})

describe('buildListRows distance and order', () => {
  it('computes haversine miles', () => {
    const rows = buildListRows([rest('a', { latitude: 0, longitude: 1 })], [], { latitude: 0, longitude: 0 })
    expect(rows[0].distance_miles).toBeCloseTo(69.09, 1)
  })

  it('is null without here or coordinates', () => {
    expect(buildListRows([rest('a', { latitude: 0, longitude: 1 })], [], null)[0].distance_miles).toBeNull()
    expect(buildListRows([rest('a')], [], { latitude: 0, longitude: 0 })[0].distance_miles).toBeNull()
  })

  it('orders by 0.5-mile bucket, then rating desc, unknown distance last', () => {
    const deg = 1 / 69.09
    const here = { latitude: 0, longitude: 0 }
    const rows = buildListRows(
      [
        rest('none'),
        rest('low', { latitude: 0, longitude: 1.0 * deg }),
        rest('high', { latitude: 0, longitude: 1.1 * deg }),
        rest('near', { latitude: 0, longitude: 0.1 * deg }),
      ],
      [
        visit('v1', 'low', { rating: 2 }),
        visit('v2', 'high', { rating: 5 }),
        visit('v3', 'none', { rating: 5 }),
      ],
      here,
    )
    expect(rows.map((r) => r.id)).toEqual(['near', 'high', 'low', 'none'])
  })

  it('puts null ratings after rated within a bucket', () => {
    const rows = buildListRows([rest('a'), rest('b')], [visit('v', 'b', { rating: 1 })], null)
    expect(rows.map((r) => r.id)).toEqual(['b', 'a'])
  })
})

describe('tags', () => {
  it('buildTagLinks resolves restaurant and visit tags', () => {
    const links = buildTagLinks(
      [tag('t1', 'x', { restaurant_id: 'r1' }), tag('t2', 'y', { visit_id: 'v1' })],
      [visit('v1', 'r2')],
    )
    expect(links).toEqual([
      { label: 'x', restaurant_id: 'r1', visit_restaurant_id: null },
      { label: 'y', restaurant_id: null, visit_restaurant_id: 'r2' },
    ])
  })

  it('distinctTagLabels is sorted and unique', () => {
    expect(distinctTagLabels([tag('1', 'b'), tag('2', 'a'), tag('3', 'b')])).toEqual(['a', 'b'])
  })
})

describe('searchExistingRestaurants', () => {
  const rs = [
    rest('1', { name: 'Taco Town' }),
    rest('2', { name: 'Tacos El Rey', status: 'want_to_try' }),
    rest('3', { name: 'taco shack' }),
    rest('4', { name: 'Pizza' }),
  ]
  const vs = [visit('a', '1', { visit_date: '2026-01-01' }), visit('b', '3', { visit_date: '2026-05-01' })]

  it('matches case-insensitively, latest visit first, never-visited last', () => {
    const res = searchExistingRestaurants(rs, vs, 'TACO')
    expect(res.map((r) => r.id)).toEqual(['3', '1', '2'])
    expect(res[0]).toEqual({ id: '3', name: 'taco shack', status: 'been_there', last_visit_date: '2026-05-01' })
    expect(res[2].last_visit_date).toBeNull()
  })

  it('caps at limit', () => {
    expect(searchExistingRestaurants(rs, vs, 'taco', 2)).toHaveLength(2)
  })
})
