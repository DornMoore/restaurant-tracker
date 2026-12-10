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
// (undefined column, type mismatch). They need a code or data fix.
// 42501 (insufficient privilege) is the exception, see needsSignin.
const PERMANENT_CODES = [/^22...$/, /^23...$/, /^42...$/]

function isPermanent(err: RemoteError): boolean {
  return typeof err.code === 'string' && PERMANENT_CODES.some((re) => re.test(err.code!))
}

// The tables grant everything to `authenticated` with RLS `using (true)` and
// nothing to `anon` (migration 0004), so 42501 only means the request went
// out without a user session (e.g. after sign-out supabase-js falls back to
// the anon key). Checked before isPermanent: signing in again fixes it, so
// the entries must stay pending, not go stuck.
function needsSignin(err: RemoteError): boolean {
  return err.status === 401 || err.status === 403 || err.code === '42501'
}

function classifyTemporary(err: RemoteError): Exclude<SyncResult, 'synced'> {
  if (err.network) return 'offline'
  if (needsSignin(err)) return 'needs-signin'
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

// Engine bookkeeping kept on outbox records (Dexie stores extra fields):
// `heldBy` is the seq of the stuck root entry this one was held back for.
// A root is a stuck entry that failed on its own (no heldBy).
type Entry = OutboxEntry & { heldBy?: number }

const HELD_MESSAGE = 'Waiting on another change that could not be saved'

let lastError: string | null = null
let stuckListener: (() => void) | null = null

/** Message of the last temporary error that stopped a sync; null after a clean run. */
export function getLastSyncError(): string | null {
  return lastError
}

/** Called after retryStuck/discardStuck change the outbox (the sync loop recounts and re-syncs). */
export function setStuckChangeListener(fn: (() => void) | null): void {
  stuckListener = fn
}

const errorMessage = (ex: unknown) => (ex instanceof Error ? ex.message : String(ex))

async function send(remote: Remote, entry: Entry): Promise<RemoteError | null> {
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
    return { message: errorMessage(ex) }
  }
}

/**
 * Seqs of entries that must wait behind a stuck root. A stuck `put` means
 * the row is not on the server, so everything built on it waits (a patch
 * would hit zero rows and be dropped; a later retry would upload the stale
 * create-time snapshot). A stuck `patch`/`delete` row does exist remotely,
 * so only later entries for the same row wait, to keep field order.
 */
function heldBehind(all: Entry[], root: Entry): Entry[] {
  if (root.op === 'put') {
    const ids = collectDependents(all, [root.rowId])
    return all.filter((e) => e.seq !== root.seq && ids.has(e.rowId))
  }
  return all.filter((e) => e.rowId === root.rowId && e.table === root.table && e.seq! > root.seq!)
}

function blockingRoot(all: Entry[], entry: Entry): Entry | undefined {
  return all.find(
    (root) =>
      root.state === 'stuck' &&
      root.heldBy === undefined &&
      heldBehind(all, root).some((e) => e.seq === entry.seq),
  )
}

async function hold(seqs: number[], root: Entry, reason: string): Promise<void> {
  if (seqs.length === 0) return
  await db.outbox
    .where('seq')
    .anyOf(seqs)
    .modify((e: Entry) => {
      e.state = 'stuck'
      e.error = `${HELD_MESSAGE}: ${reason}`
      e.heldBy = root.seq
    })
}

// Walks pending entries in seq order, re-reading the outbox each step so an
// entry marked stuck (or added) mid-run is seen. Returns null when the
// upload finished without a temporary error. Checks shouldContinue before
// each entry, so a stop or sign-out leaves the rest pending.
async function upload(
  remote: Remote,
  shouldContinue: () => boolean,
): Promise<Exclude<SyncResult, 'synced'> | null> {
  let last = 0
  for (;;) {
    if (!shouldContinue()) return STOPPED
    const all: Entry[] = await db.outbox.orderBy('seq').toArray()
    const entry = all.find((e) => e.seq! > last && e.state === 'pending')
    if (!entry) return null
    last = entry.seq!

    const root = blockingRoot(all, entry)
    if (root) {
      await hold([entry.seq!], root, root.error ?? '')
      continue
    }

    const err = await send(remote, entry)
    if (!err) {
      await db.outbox.delete(entry.seq!)
      continue
    }
    if (needsSignin(err) || !isPermanent(err)) {
      lastError = err.message
      return classifyTemporary(err)
    }

    const others = heldBehind(all, entry)
      .filter((e) => e.state === 'pending')
      .map((e) => e.seq!)
    await db.transaction('rw', db.outbox, async () => {
      await db.outbox
        .where('seq')
        .equals(entry.seq!)
        .modify((e: Entry) => {
          e.state = 'stuck'
          e.error = err.message
          delete e.heldBy
        })
      await hold(others, entry, err.message)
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
    } catch (ex) {
      lastError = errorMessage(ex)
      return 'retry-later'
    }
    if (res.error) {
      lastError = res.error.message
      return classifyTemporary(res.error)
    }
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

// What a run that was told to stop returns. The outbox still holds the
// entries it did not send; the caller that stopped it ignores the result.
const STOPPED = 'retry-later' as const

export type RunSyncOptions = {
  /** Checked before each upload entry and before the download; false stops the run. */
  shouldContinue?: () => boolean
}

const always = () => true

let inflight: Promise<SyncResult> | null = null
let inflightShouldContinue: (() => boolean) | undefined

/**
 * Upload then download. A call while a run with the same shouldContinue is
 * in progress joins that run. A call with a different one (a new sync loop
 * after sign-out and sign-in) waits for the old run to end, then starts its
 * own, so it never reports a result the old loop's stop produced.
 */
export async function runSync(remote: Remote, opts: RunSyncOptions = {}): Promise<SyncResult> {
  const shouldContinue = opts.shouldContinue
  while (inflight && inflightShouldContinue !== shouldContinue) {
    await inflight.catch(() => undefined)
  }
  if (!inflight) {
    const go = shouldContinue ?? always
    inflightShouldContinue = shouldContinue
    let run: Promise<SyncResult> | undefined = undefined
    run = (async () => {
      try {
        const result =
          (await upload(remote, go)) ?? (go() ? await download(remote) : STOPPED) ?? 'synced'
        if (result === 'synced') lastError = null
        return result
      } finally {
        if (inflight === run) {
          inflight = null
          inflightShouldContinue = undefined
        }
      }
    })()
    inflight = run
  }
  return inflight
}

const release = (e: Entry) => {
  e.state = 'pending'
  delete e.error
  delete e.heldBy
}

/**
 * Put a stuck entry, and the entries held back for it, back in the upload
 * queue. Does nothing unless the entry is stuck.
 */
export async function retryStuck(seq: number): Promise<void> {
  const acted = await db.transaction('rw', db.outbox, async () => {
    const target: Entry | undefined = await db.outbox.get(seq)
    if (target?.state !== 'stuck') return false
    await db.outbox
      .filter((e: Entry) => e.seq === seq || (e.state === 'stuck' && e.heldBy === seq))
      .modify(release)
    return true
  })
  if (acted) stuckListener?.()
}

/**
 * Drop a stuck entry. Does nothing unless the entry is stuck.
 * - A stuck `put` never reached the server: drop it, every stuck entry built
 *   on its row, and the local rows of every dropped `put`.
 * - A stuck `patch`/`delete`: drop only that entry and return the entries
 *   held back for it to the queue (their rows exist remotely, so they can
 *   still upload). The next download restores the server's version of the
 *   row the dropped entry touched.
 */
export async function discardStuck(seq: number): Promise<void> {
  const acted = await db.transaction('rw', [...TABLES.map((n) => db[n]), db.outbox], async () => {
    const all: Entry[] = await db.outbox.toArray()
    const target = all.find((e) => e.seq === seq)
    if (target?.state !== 'stuck') return false

    if (target.op === 'put') {
      const ids = collectDependents(all, [target.rowId])
      const drop = all.filter((e) => e.seq === seq || (e.state === 'stuck' && ids.has(e.rowId)))
      await db.outbox.bulkDelete(drop.map((e) => e.seq!))
      for (const e of drop) {
        if (e.op === 'put') await table(e.table).delete(e.rowId)
      }
    } else {
      await db.outbox.delete(seq)
      await db.outbox.filter((e: Entry) => e.state === 'stuck' && e.heldBy === seq).modify(release)
    }
    return true
  })
  if (acted) stuckListener?.()
}
