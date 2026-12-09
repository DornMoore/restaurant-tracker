import { reactive, ref } from 'vue'
import { db } from '../data/db'
import { setWriteListener } from '../data/repo'
import { runSync, type SyncResult } from './engine'
import type { Remote } from './remote'

// Drives runSync: at start, when the browser comes back online, when the tab
// becomes visible, about a second after each local write, and every 60 s.
// Never while signed out or offline.

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'offline' | 'needs-signin'

export const syncState = reactive({
  status: 'idle' as SyncStatus,
  pending: 0,
  stuck: 0,
})

const browserOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false

export const isOnline = ref(browserOnline())

const DEBOUNCE_MS = 1000
const INTERVAL_MS = 60_000

// 'retry-later' has no status of its own: the run stopped on a temporary
// server error, the outbox still holds the entries, and the next trigger
// retries. Show it as idle with the pending count.
const STATUS_FOR: Record<SyncResult, SyncStatus> = {
  synced: 'synced',
  offline: 'offline',
  'needs-signin': 'needs-signin',
  'retry-later': 'idle',
}

type Loop = {
  remote: Remote
  isSignedIn: () => boolean
  interval: ReturnType<typeof setInterval>
  debounce: ReturnType<typeof setTimeout> | null
  running: boolean
  rerun: boolean
  cleanup: (() => void)[]
}

let loop: Loop | null = null

async function refreshCounts(): Promise<void> {
  const [pending, stuck] = await Promise.all([
    db.outbox.where('state').equals('pending').count(),
    db.outbox.where('state').equals('stuck').count(),
  ])
  syncState.pending = pending
  syncState.stuck = stuck
}

async function syncNow(): Promise<void> {
  const current = loop
  if (!current) return
  if (current.running) {
    // A run may already be past its upload step; go again when it ends so
    // this request's write is not left waiting for the 60 s timer.
    current.rerun = true
    return
  }
  current.running = true
  try {
    do {
      current.rerun = false
      isOnline.value = browserOnline()
      if (!isOnline.value) {
        syncState.status = 'offline'
        break
      }
      if (!current.isSignedIn()) {
        syncState.status = 'idle'
        break
      }
      syncState.status = 'syncing'
      const result = await runSync(current.remote)
      if (loop === current) syncState.status = STATUS_FOR[result]
    } while (current.rerun && loop === current)
  } catch {
    if (loop === current) syncState.status = 'idle'
  } finally {
    current.running = false
    await refreshCounts()
  }
}

/** Ask for a sync soon; calls within about a second collapse into one run. */
export function requestSync(): void {
  if (!loop) return
  if (loop.debounce) clearTimeout(loop.debounce)
  loop.debounce = setTimeout(() => {
    if (loop) loop.debounce = null
    void syncNow()
  }, DEBOUNCE_MS)
}

export function startSyncLoop(remote: Remote, isSignedIn: () => boolean): void {
  stopSyncLoop()
  const cleanup: (() => void)[] = []

  if (typeof window !== 'undefined') {
    const onOnline = () => {
      isOnline.value = true
      void syncNow()
    }
    const onOffline = () => {
      isOnline.value = false
      syncState.status = 'offline'
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    cleanup.push(() => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    })
  }
  if (typeof document !== 'undefined') {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void syncNow()
    }
    document.addEventListener('visibilitychange', onVisible)
    cleanup.push(() => document.removeEventListener('visibilitychange', onVisible))
  }

  setWriteListener(() => {
    void refreshCounts()
    requestSync()
  })
  cleanup.push(() => setWriteListener(null))

  loop = {
    remote,
    isSignedIn,
    interval: setInterval(() => void syncNow(), INTERVAL_MS),
    debounce: null,
    running: false,
    rerun: false,
    cleanup,
  }
  void syncNow()
}

export function stopSyncLoop(): void {
  if (!loop) return
  clearInterval(loop.interval)
  if (loop.debounce) clearTimeout(loop.debounce)
  for (const fn of loop.cleanup) fn()
  loop = null
  syncState.status = 'idle'
}
