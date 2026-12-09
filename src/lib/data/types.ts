// Local record shapes. Mirror the Postgres columns in supabase/migrations/
// (and the legacy PowerSync schema in src/lib/powersync/schema.ts).

export type TableName = 'restaurants' | 'visits' | 'tags' | 'review_links'

export interface RestaurantRecord {
  id: string
  name: string
  cuisine: string | null
  price_tier: string | null // '$' | '$$' | '$$$'
  status: 'want_to_try' | 'been_there'
  latitude: number | null
  longitude: number | null
  location_label: string | null
  mapbox_id: string | null
  website: string | null
  phone: string | null
  description: string | null
  yelp_url: string | null
  tripadvisor_url: string | null
  photo_url: string | null
  created_at: string // ISO 8601
  updated_at: string // ISO 8601
}

export interface VisitRecord {
  id: string
  restaurant_id: string
  visit_date: string // yyyy-mm-dd
  items_ordered: string | null
  rating: number | null // 1-5
  notes: string | null
  wouldnt_go_back: boolean
  created_at: string
  updated_at: string
}

export interface TagRecord {
  id: string
  label: string
  restaurant_id: string | null
  visit_id: string | null
  created_at: string
}

export interface ReviewLinkRecord {
  id: string
  restaurant_id: string
  label: string
  url: string
  created_at: string
}

export interface OutboxEntry {
  seq?: number
  table: TableName
  op: 'put' | 'patch' | 'delete'
  rowId: string
  fields?: Record<string, unknown>
  state: 'pending' | 'stuck'
  error?: string
  // Set by the sync engine: seq of the stuck root entry this one waits behind.
  heldBy?: number
  createdAt: string
}
