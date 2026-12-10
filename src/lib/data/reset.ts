import { db } from './db'

/**
 * Empties the four data tables and the outbox. Returns 'blocked' (changing
 * nothing) when the outbox still holds changes that never reached the server,
 * unless `force` is set.
 */
export async function resetLocalData(options?: { force?: boolean }): Promise<'reset' | 'blocked'> {
  return db.transaction(
    'rw',
    [db.restaurants, db.visits, db.tags, db.review_links, db.outbox],
    async () => {
      if (!options?.force && (await db.outbox.count()) > 0) return 'blocked'
      await Promise.all([
        db.restaurants.clear(),
        db.visits.clear(),
        db.tags.clear(),
        db.review_links.clear(),
        db.outbox.clear(),
      ])
      return 'reset'
    },
  )
}
