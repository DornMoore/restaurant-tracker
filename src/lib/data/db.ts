import Dexie, { type Table } from 'dexie'
import type {
  OutboxEntry,
  RestaurantRecord,
  ReviewLinkRecord,
  TagRecord,
  VisitRecord,
} from './types'

class AppDb extends Dexie {
  restaurants!: Table<RestaurantRecord, string>
  visits!: Table<VisitRecord, string>
  tags!: Table<TagRecord, string>
  review_links!: Table<ReviewLinkRecord, string>
  outbox!: Table<OutboxEntry, number>

  constructor() {
    super('restaurant-tracker')
    this.version(1).stores({
      restaurants: 'id, mapbox_id',
      visits: 'id, restaurant_id',
      tags: 'id, restaurant_id, visit_id',
      review_links: 'id, restaurant_id',
      outbox: '++seq, state, rowId',
    })
  }
}

export const db = new AppDb()
