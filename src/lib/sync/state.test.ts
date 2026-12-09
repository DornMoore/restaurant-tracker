import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../data/db'
import { createRestaurant, setWriteListener } from '../data/repo'
import { discardStuck } from './engine'
import type { Remote } from './remote'
import { requestSync, startSyncLoop, stopSyncLoop, syncState } from './state'

function countingRemote() {
  let fetches = 0
  const remote: Remote = {
    put: async () => null,
    patch: async () => null,
    remove: async () => null,
    fetchAll: async (table) => {
      if (table === 'restaurants') fetches++
      return { rows: [], error: null }
    },
  }
  return { remote, fetches: () => fetches }
}

beforeEach(async () => {
  setWriteListener(null)
  await Promise.all([
    db.restaurants.clear(),
    db.visits.clear(),
    db.tags.clear(),
    db.review_links.clear(),
    db.outbox.clear(),
  ])
  // Fake only the timers the loop uses; fake-indexeddb needs real setImmediate.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.stubGlobal('navigator', { onLine: true })
})

afterEach(() => {
  stopSyncLoop()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('sync loop', () => {
  it('syncs at start, and debounces three quick requests into one run', async () => {
    const f = countingRemote()
    startSyncLoop(f.remote, () => true)
    await vi.waitFor(() => expect(syncState.status).toBe('synced'))
    expect(f.fetches()).toBe(1)

    requestSync()
    await vi.advanceTimersByTimeAsync(40)
    requestSync()
    await vi.advanceTimersByTimeAsync(40)
    requestSync()
    expect(f.fetches()).toBe(1)

    await vi.advanceTimersByTimeAsync(1100)
    await vi.waitFor(() => expect(f.fetches()).toBe(2))
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.fetches()).toBe(2)
  })

  it('runs nothing while signed out, but keeps the pending count current', async () => {
    const f = countingRemote()
    startSyncLoop(f.remote, () => false)

    await createRestaurant({ name: 'R' })
    requestSync()
    await vi.advanceTimersByTimeAsync(61_000)

    expect(f.fetches()).toBe(0)
    await vi.waitFor(() => expect(syncState.pending).toBe(1))
    expect(syncState.stuck).toBe(0)
  })

  it('runs nothing while the browser is offline', async () => {
    vi.stubGlobal('navigator', { onLine: false })
    const f = countingRemote()
    startSyncLoop(f.remote, () => true)

    requestSync()
    await vi.advanceTimersByTimeAsync(61_000)

    expect(f.fetches()).toBe(0)
    await vi.waitFor(() => expect(syncState.status).toBe('offline'))
  })

  it('a local write triggers a sync about a second later', async () => {
    const f = countingRemote()
    startSyncLoop(f.remote, () => true)
    await vi.waitFor(() => expect(f.fetches()).toBe(1))

    await createRestaurant({ name: 'R' })
    await vi.advanceTimersByTimeAsync(1100)

    await vi.waitFor(() => expect(f.fetches()).toBe(2))
    await vi.waitFor(() => expect(syncState.pending).toBe(0))
  })

  it('syncs again every 60 s', async () => {
    const f = countingRemote()
    startSyncLoop(f.remote, () => true)
    await vi.waitFor(() => expect(f.fetches()).toBe(1))

    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(f.fetches()).toBe(2))
  })
})

describe('sync loop errors (fix round 1)', () => {
  it('records the temporary error, warns once per distinct message, clears on success', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let failing = true
    const f = countingRemote()
    f.remote.fetchAll = async () =>
      failing ? { rows: [], error: { message: 'server error', status: 500 } } : { rows: [], error: null }

    startSyncLoop(f.remote, () => true)
    await vi.waitFor(() => expect(syncState.lastError).toBe('server error'))
    requestSync()
    await vi.advanceTimersByTimeAsync(1100)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(warn).toHaveBeenCalledTimes(1)

    failing = false
    requestSync()
    await vi.advanceTimersByTimeAsync(1100)
    await vi.waitFor(() => expect(syncState.lastError).toBeNull())
    expect(syncState.status).toBe('synced')
  })

  it('records a thrown remote error message', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const f = countingRemote()
    f.remote.fetchAll = async () => {
      throw new Error('kaboom')
    }
    startSyncLoop(f.remote, () => true)
    await vi.waitFor(() => expect(syncState.lastError).toBe('kaboom'))
  })

  it('recounts and re-syncs after a stuck entry is discarded', async () => {
    const f = countingRemote()
    f.remote.put = async () => ({ message: 'rls', code: '42501' })
    startSyncLoop(f.remote, () => false)
    await createRestaurant({ name: 'R' })
    // Mark it stuck directly; signed out, so no sync runs.
    const [entry] = await db.outbox.toArray()
    await db.outbox.update(entry.seq!, { state: 'stuck', error: 'rls' })
    requestSync()
    await vi.advanceTimersByTimeAsync(1100)
    await vi.waitFor(() => expect(syncState.stuck).toBe(1))

    await discardStuck(entry.seq!)
    await vi.waitFor(() => expect(syncState.stuck).toBe(0))
  })
})
