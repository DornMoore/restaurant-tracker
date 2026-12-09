import type { Table } from 'dexie'
import { db } from '../data/db'
import type { OutboxEntry, TableName } from '../data/types'
import type { Remote, RemoteError } from './remote'

// One sync = upload the outbox, then re-download every table.
//
// Writes here go straight to `db`, never through the repo functions: those
// notify the write listener, which would make every sync trigger another.

export type SyncResult = 'synced' | 'offline' | 'retry-later' | 'needs-signin'

const TABLES: TableName[] = ['restaurants', 'visits', 'tags', 'review_links']

// Postgres classes that never succeed on retry: 22 data exception,
// 23 integrity constraint (FK, unique, not null), 42 syntax / access rule
// (RLS, undefined column, type mismatch). They need a code or data fix.
const PERMANENT_CODES = [/^22...$/, /^23...$/, /^42...$/]

function isPermanent(err: RemoteError): boolean {
  return typeof err.code === 'string' && PERMANENT_CODES.some((re) => re.test(err.code!))
}

function classifyTemporary(err: RemoteError): Exclude<SyncResult, 'synced'> {
  if (err.network) return 'offline'
  if (err.status === 401 || err.status === 403) return 'needs-signin'
  return 'retry-later'
}

const table = (name: TableName) => db[name] as unknown as Table<Record<string, unknown>, string>

/**
 * Row ids that depend on any of `seedRowIds`, seeds included. An entry
 * depends on a row if its rowId is that row, or its fields.restaurant_id /
 * fields.visit_id points at it; repeated until nothing changes, so a
 * restaurant pulls in its visits and those visits' tags.
 */
export function collectDependents(entries: OutboxEntry[], seedRowIds: string[]): Set<string> {
  const ids = new Set(seedRowIds)
  let changed = true
  while (changed) {
    changed = false
    for (const e of entries) {
      if (ids.has(e.rowId)) continue
      const parent = [e.fields?.restaurant_id, e.fields?.visit_id]
      if (parent.some((p) => typeof p === 'string' && ids.has(p))) {
        ids.add(e.rowId)
        changed = true
      }
    }
  }
  return ids
}

async function send(remote: Remote, entry: OutboxEntry): Promise<RemoteError | null> {
  try {
    switch (entry.op) {
      case 'put':
        return await remote.put(entry.table, { ...entry.fields, id: entry.rowId })
      case 'patch':
        return await remote.patch(entry.table, entry.rowId, entry.fields ?? {})
      case 'delete':
        return await remote.remove(entry.table, entry.rowId)
    }
  } catch (ex) {
    // An unexpected throw is never treated as permanent: keep the entry.
    return { message: ex instanceof Error ? ex.message : String(ex) }
  }
}

async function markStuck(seqs: number[], error: string): Promise<void> {
  await db.outbox.where('seq').anyOf(seqs).modify({ state: 'stuck', error })
}

// Walks pending entries in seq order, re-reading the outbox each step so an
// entry marked stuck (or added) mid-run is seen. Returns null when the
// upload finished without a temporary error.
async function upload(remote: Remote): Promise<Exclude<SyncResult, 'synced'> | null> {
  let last = 0
  for (;;) {
    const all = await db.outbox.orderBy('seq').toArray()
    const entry = all.find((e) => e.seq! > last && e.state === 'pending')
    if (!entry) return null
    last = entry.seq!

    // Hold back anything that builds on a stuck row: a patch sent now would
    // hit zero remote rows and be dropped, and a retried put would then
    // upload its stale create-time snapshot.
    const stuck = all.filter((e) => e.state === 'stuck')
    if (stuck.length > 0) {
      const blocked = collectDependents(all, stuck.map((e) => e.rowId))
      if (blocked.has(entry.rowId)) {
        await markStuck([entry.seq!], 'Waiting on another change that could not be saved')
        continue
      }
    }

    const err = await send(remote, entry)
    if (!err) {
      await db.outbox.delete(entry.seq!)
      continue
    }
    if (!isPermanent(err)) return classifyTemporary(err)

    const dependents = collectDependents(all, [entry.rowId])
    const others = all
      .filter((e) => e.seq !== entry.seq && e.state === 'pending' && dependents.has(e.rowId))
      .map((e) => e.seq!)
    await db.transaction('rw', db.outbox, async () => {
      await markStuck([entry.seq!], err.message)
      if (others.length > 0) {
        await markStuck(others, `Waiting on another change that could not be saved: ${err.message}`)
      }
    })
  }
}

// Fetch everything first so a failure changes nothing; then apply in one
// transaction, reading protectedIds inside it so a local write that landed
// during the fetch is not wiped as "missing remotely".
async function download(remote: Remote): Promise<Exclude<SyncResult, 'synced'> | null> {
  const fetched = new Map<TableName, Record<string, unknown>[]>()
  for (const name of TABLES) {
    let res: Awaited<ReturnType<Remote['fetchAll']>>
    try {
      res = await remote.fetchAll(name)
    } catch {
      return 'retry-later'
    }
    if (res.error) return classifyTemporary(res.error)
    fetched.set(name, res.rows)
  }

  await db.transaction('rw', [...TABLES.map((n) => db[n]), db.outbox], async () => {
    const protectedIds = new Set((await db.outbox.toArray()).map((e) => e.rowId))
    for (const name of TABLES) {
      const rows = fetched.get(name)!
      const remoteIds = new Set(rows.map((r) => r.id as string))
      await table(name).bulkPut(rows.filter((r) => !protectedIds.has(r.id as string)))
      const localIds = (await table(name).toCollection().primaryKeys()) as string[]
      const gone = localIds.filter((id) => !remoteIds.has(id) && !protectedIds.has(id))
      if (gone.length > 0) await table(name).bulkDelete(gone)
    }
  })
  return null
}

let inflight: Promise<SyncResult> | null = null

/** Upload then download. A call while a run is in progress joins that run. */
export function runSync(remote: Remote): Promise<SyncResult> {
  if (!inflight) {
    inflight = (async () => {
      try {
        return (await upload(remote)) ?? (await download(remote)) ?? 'synced'
      } finally {
        inflight = null
      }
    })()
  }
  return inflight
}

async function stuckGroup(seq: number): Promise<OutboxEntry[]> {
  const all = await db.outbox.toArray()
  const entry = all.find((e) => e.seq === seq)
  if (!entry) return []
  const ids = collectDependents(all, [entry.rowId])
  return all.filter((e) => e.seq === seq || (e.state === 'stuck' && ids.has(e.rowId)))
}

/** Put a stuck entry and its stuck dependents back in the upload queue. */
export async function retryStuck(seq: number): Promise<void> {
  await db.transaction('rw', db.outbox, async () => {
    const group = await stuckGroup(seq)
    await db.outbox
      .where('seq')
      .anyOf(group.map((e) => e.seq!))
      .modify((e) => {
        e.state = 'pending'
        delete e.error
      })
  })
}

/**
 * Drop a stuck entry and its stuck dependents. A dropped put never reached
 * the server, so its local row goes too; rows from dropped patch/delete
 * entries are restored from the server by the next download.
 */
export async function discardStuck(seq: number): Promise<void> {
  await db.transaction('rw', [...TABLES.map((n) => db[n]), db.outbox], async () => {
    const group = await stuckGroup(seq)
    await db.outbox.bulkDelete(group.map((e) => e.seq!))
    for (const e of group) {
      if (e.op === 'put') await table(e.table).delete(e.rowId)
    }
  })
}
