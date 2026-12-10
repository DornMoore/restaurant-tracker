import type { RestaurantRecord, TagRecord, VisitRecord } from './types'

export type ListRow = Pick<
  RestaurantRecord,
  | 'id'
  | 'name'
  | 'cuisine'
  | 'price_tier'
  | 'status'
  | 'latitude'
  | 'longitude'
  | 'location_label'
  | 'photo_url'
  | 'description'
> & {
  avg_rating: number | null
  last_visit_date: string | null
  visit_count: number
  last_wouldnt_go_back: boolean | null
  distance_miles: number | null
}

const RADIUS_MILES = 3958.8
const DEG = 0.017453293

function haversineMiles(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const a =
    Math.sin(((lat2 - lat1) * DEG) / 2) ** 2 +
    Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(((lng2 - lng1) * DEG) / 2) ** 2
  return 2 * RADIUS_MILES * Math.asin(Math.sqrt(a))
}

function groupVisits(visits: VisitRecord[]): Map<string, VisitRecord[]> {
  const map = new Map<string, VisitRecord[]>()
  for (const v of visits) {
    const list = map.get(v.restaurant_id)
    if (list) list.push(v)
    else map.set(v.restaurant_id, [v])
  }
  return map
}

function isLater(a: VisitRecord, b: VisitRecord): boolean {
  if (a.visit_date !== b.visit_date) return a.visit_date > b.visit_date
  return a.created_at > b.created_at
}

export function buildListRows(
  restaurants: RestaurantRecord[],
  visits: VisitRecord[],
  here: { latitude: number; longitude: number } | null,
): ListRow[] {
  const byRestaurant = groupVisits(visits)
  const rows = restaurants.map((r): ListRow => {
    const vs = byRestaurant.get(r.id) ?? []
    const ratings = vs.map((v) => v.rating).filter((x): x is number => x != null)
    let latest: VisitRecord | null = null
    for (const v of vs) if (!latest || isLater(v, latest)) latest = v
    const hasCoords = here != null && r.latitude != null && r.longitude != null
    return {
      id: r.id,
      name: r.name,
      cuisine: r.cuisine,
      price_tier: r.price_tier,
      status: r.status,
      latitude: r.latitude,
      longitude: r.longitude,
      location_label: r.location_label,
      photo_url: r.photo_url,
      description: r.description,
      avg_rating: ratings.length ? ratings.reduce((s, x) => s + x, 0) / ratings.length : null,
      last_visit_date: latest ? latest.visit_date : null,
      visit_count: vs.length,
      last_wouldnt_go_back: latest ? latest.wouldnt_go_back : null,
      distance_miles: hasCoords ? haversineMiles(here!.latitude, here!.longitude, r.latitude!, r.longitude!) : null,
    }
  })

  const bucket = (row: ListRow) =>
    row.distance_miles == null ? null : Math.round(row.distance_miles / 0.5) * 0.5
  // Array.prototype.sort is stable.
  return rows.sort((a, b) => {
    const ba = bucket(a)
    const bb = bucket(b)
    if (ba !== bb) {
      if (ba == null) return 1
      if (bb == null) return -1
      return ba - bb
    }
    if (a.avg_rating === b.avg_rating) return 0
    if (a.avg_rating == null) return 1
    if (b.avg_rating == null) return -1
    return b.avg_rating - a.avg_rating
  })
}

export function buildTagLinks(
  tags: TagRecord[],
  visits: VisitRecord[],
): { label: string; restaurant_id: string | null; visit_restaurant_id: string | null }[] {
  const visitRestaurant = new Map(visits.map((v) => [v.id, v.restaurant_id]))
  return tags.map((t) => ({
    label: t.label,
    restaurant_id: t.restaurant_id,
    visit_restaurant_id: t.visit_id ? (visitRestaurant.get(t.visit_id) ?? null) : null,
  }))
}

export function distinctTagLabels(tags: TagRecord[]): string[] {
  return [...new Set(tags.map((t) => t.label))].sort()
}

export function searchExistingRestaurants(
  restaurants: RestaurantRecord[],
  visits: VisitRecord[],
  query: string,
  limit = 5,
): { id: string; name: string; status: string; last_visit_date: string | null }[] {
  const q = query.toLowerCase()
  const lastDate = new Map<string, string>()
  for (const v of visits) {
    const cur = lastDate.get(v.restaurant_id)
    if (!cur || v.visit_date > cur) lastDate.set(v.restaurant_id, v.visit_date)
  }
  return restaurants
    .filter((r) => r.name.toLowerCase().includes(q))
    .map((r) => ({ id: r.id, name: r.name, status: r.status, last_visit_date: lastDate.get(r.id) ?? null }))
    .sort((a, b) => {
      if (a.last_visit_date === b.last_visit_date) return 0
      if (a.last_visit_date == null) return 1
      if (b.last_visit_date == null) return -1
      return a.last_visit_date < b.last_visit_date ? 1 : -1
    })
    .slice(0, limit)
}
