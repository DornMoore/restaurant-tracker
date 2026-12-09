<script setup lang="ts">
import { ref } from 'vue'
import { db } from '../lib/data/db'
import { useLive } from '../lib/data/useLive'
import { resetLocalData } from '../lib/data/reset'
import { discardStuck, retryStuck } from '../lib/sync/engine'
import { requestSync } from '../lib/sync/state'
import type { OutboxEntry } from '../lib/data/types'

interface IssueRow {
  entry: OutboxEntry
  label: string
  waiting: number
}

// Root stuck entries only: retrying or discarding a held entry alone does
// nothing, so those are shown as a count behind their root.
const issues = useLive<IssueRow[]>(async () => {
  const all = await db.outbox.orderBy('seq').toArray()
  const roots = all.filter((e) => e.state === 'stuck' && e.heldBy === undefined)
  const rows: IssueRow[] = []
  for (const entry of roots) {
    rows.push({
      entry,
      label: await labelFor(entry),
      waiting: all.filter((e) => e.heldBy === entry.seq).length,
    })
  }
  return rows
}, [])

async function restaurantName(id: unknown): Promise<string | null> {
  if (typeof id !== 'string') return null
  return (await db.restaurants.get(id))?.name ?? null
}

async function labelFor(entry: OutboxEntry): Promise<string> {
  try {
    let name: string | null = null
    if (entry.table === 'restaurants') {
      name = (await restaurantName(entry.rowId)) ?? (typeof entry.fields?.name === 'string' ? entry.fields.name : null)
    } else if (entry.table === 'visits') {
      const visit = await db.visits.get(entry.rowId)
      name = await restaurantName(visit?.restaurant_id ?? entry.fields?.restaurant_id)
    } else {
      name = await restaurantName(entry.fields?.restaurant_id)
    }
    return name ?? entry.rowId
  } catch {
    return entry.rowId
  }
}

const confirmingDiscardSeq = ref<number | null>(null)

async function discard(seq: number) {
  confirmingDiscardSeq.value = null
  await discardStuck(seq)
}

// null = idle, 'confirm' = blocked, user must confirm a forced reset.
const resetStep = ref<null | 'confirm'>(null)

const emit = defineEmits<{ close: [] }>()

// After a reset, recount the header and re-download the data.
function afterReset() {
  resetStep.value = null
  requestSync()
  emit('close')
}

async function reset() {
  const result = await resetLocalData()
  if (result === 'blocked') resetStep.value = 'confirm'
  else afterReset()
}

async function forceReset() {
  await resetLocalData({ force: true })
  afterReset()
}
</script>

<template>
  <section id="sync-issues" class="mx-auto max-w-2xl border-b border-zinc-200 px-4 py-3 text-sm dark:border-zinc-800">
    <h2 class="font-medium text-zinc-900 dark:text-zinc-50">Changes that couldn't be saved</h2>
    <p v-if="issues.length === 0" class="mt-1 text-xs text-zinc-500 dark:text-zinc-300">Nothing is stuck.</p>
    <ul v-else class="mt-2 space-y-2">
      <li v-for="row in issues" :key="row.entry.seq" class="rounded-lg border border-red-200 p-2 dark:border-red-900/50">
        <p class="text-zinc-900 dark:text-zinc-50">
          <span class="font-medium">{{ row.entry.table }}</span> ({{ row.entry.op }}): {{ row.label }}
        </p>
        <p class="text-xs text-red-700 dark:text-red-400">{{ row.entry.error }}</p>
        <p v-if="row.waiting > 0" class="text-xs text-zinc-500 dark:text-zinc-300">
          {{ row.waiting }} other change{{ row.waiting === 1 ? '' : 's' }} waiting behind this one
        </p>
        <div v-if="confirmingDiscardSeq !== row.entry.seq" class="mt-2 flex gap-3 text-xs">
          <button type="button" class="underline text-zinc-700 dark:text-zinc-200" @click="retryStuck(row.entry.seq!)">Retry</button>
          <button type="button" class="underline text-red-600" @click="confirmingDiscardSeq = row.entry.seq!">Discard</button>
        </div>
        <div v-else class="mt-2 text-xs">
          <p class="text-red-700 dark:text-red-400">Discard this change{{ row.waiting > 0 ? ' and what depends on it' : '' }}? This can't be undone.</p>
          <div class="mt-1 flex gap-2">
            <button type="button" class="rounded-lg bg-red-600 px-3 py-1 text-white" @click="discard(row.entry.seq!)">Yes, discard</button>
            <button type="button" class="rounded-lg px-3 py-1 text-zinc-500 dark:text-zinc-300" @click="confirmingDiscardSeq = null">Cancel</button>
          </div>
        </div>
      </li>
    </ul>

    <div class="mt-3 border-t border-zinc-200 pt-2 dark:border-zinc-800">
      <button v-if="resetStep === null" type="button" class="text-xs text-red-600 underline" @click="reset">Reset local data</button>
      <div v-else class="text-xs">
        <p class="text-red-700 dark:text-red-400">
          Some changes haven't reached the server yet. Resetting now will lose them for good. Reset anyway?
        </p>
        <div class="mt-1 flex gap-2">
          <button type="button" class="rounded-lg bg-red-600 px-3 py-1 text-white" @click="forceReset">Yes, reset and lose them</button>
          <button type="button" class="rounded-lg px-3 py-1 text-zinc-500 dark:text-zinc-300" @click="resetStep = null">Cancel</button>
        </div>
      </div>
    </div>
  </section>
</template>
