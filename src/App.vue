<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from './stores/auth'
import { useThemeStore } from './stores/theme'
import { getCurrentSession, supabase } from './lib/auth/authService'
import { createSupabaseRemote } from './lib/sync/remote'
import { isOnline, startSyncLoop, stopSyncLoop, syncState } from './lib/sync/state'
import SyncIssues from './components/SyncIssues.vue'

const auth = useAuthStore()
const theme = useThemeStore()
const router = useRouter()

const showIssues = ref(false)

// One text per state. Order matters: offline and needs-signin win over the
// counts, since nothing is uploading in those states.
const statusLabel = computed(() => {
  if (syncState.status === 'needs-signin') return 'Sign in again'
  if (syncState.status === 'offline' || !isOnline.value) return 'Offline'
  if (syncState.status === 'syncing') return 'Syncing…'
  if (syncState.pending > 0) return `${syncState.pending} waiting`
  return 'Synced'
})
const statusClass = computed(() => {
  if (syncState.status === 'offline' || !isOnline.value) return 'text-zinc-400'
  if (syncState.status === 'needs-signin') return 'text-amber-600'
  if (statusLabel.value === 'Synced') return 'text-emerald-600'
  return 'text-zinc-500 dark:text-zinc-300'
})

// Runs the sync loop for as long as a session exists. Covers a session
// already present once auth is ready and one that appears later via login.
// The loop also asks the Supabase client for a live session before each
// sync, so nothing is sent with the anon key (see lib/sync/state.ts).
async function hasLiveSession(): Promise<boolean> {
  try {
    const { data } = await supabase.auth.getSession()
    return !!data.session
  } catch {
    return false
  }
}

let syncing = false
watch(
  () => auth.isLoggedIn,
  (loggedIn) => {
    if (loggedIn && !syncing) {
      syncing = true
      startSyncLoop(createSupabaseRemote(supabase), () => !!getCurrentSession(), hasLiveSession)
    } else if (!loggedIn && syncing) {
      syncing = false
      stopSyncLoop()
      showIssues.value = false
    }
  },
  { immediate: true },
)

async function onLogout() {
  await auth.logout()
  // The router guard only runs on navigation — without this, signing out
  // while already sitting on a protected page wouldn't hide it until the
  // next click. See src/router/index.ts.
  router.push({ name: 'login' })
}

onMounted(() => {
  theme.init()
  auth.listen()
})
</script>

<template>
  <div class="min-h-svh bg-zinc-50 dark:bg-zinc-950">
    <header class="border-b border-zinc-200 dark:border-zinc-800">
      <div class="mx-auto flex max-w-2xl items-center justify-between px-4 py-3">
        <!-- No data without a session (see router/index.ts's guard) — nav
             and sync status are chrome, not data, but showing them past a
             hard login gate reads as inconsistent, so they're hidden too
             until signed in. -->
        <nav v-if="auth.isLoggedIn" class="flex gap-4 text-sm font-medium">
          <RouterLink :to="{ name: 'restaurants' }" class="text-zinc-900 dark:text-zinc-50">Restaurants</RouterLink>
        </nav>
        <div class="flex items-center gap-3">
          <!-- Also picks Navigation Day/Night as the basemap on any open
               map — see PRD.md follow-up ("our two main basemaps"). -->
          <button type="button" class="text-xs text-zinc-500 dark:text-zinc-300" :title="theme.theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'" @click="theme.toggle()">
            {{ theme.theme === 'dark' ? '🌙' : '☀️' }}
          </button>
          <template v-if="auth.isLoggedIn">
            <RouterLink
              v-if="syncState.status === 'needs-signin'"
              :to="{ name: 'login' }"
              class="text-xs underline"
              :class="statusClass"
              :title="syncState.lastError ?? undefined"
            >
              {{ statusLabel }}
            </RouterLink>
            <button
              v-else
              type="button"
              class="text-xs"
              :class="statusClass"
              :title="syncState.lastError ?? undefined"
              :aria-expanded="showIssues"
              aria-controls="sync-issues"
              @click="showIssues = !showIssues"
            >
              {{ statusLabel }}
            </button>
            <button
              v-if="syncState.stuck > 0"
              type="button"
              class="text-xs text-red-600 underline"
              :aria-expanded="showIssues"
              aria-controls="sync-issues"
              @click="showIssues = !showIssues"
            >
              {{ syncState.stuck }} couldn't be saved
            </button>
          </template>
          <RouterLink v-if="!auth.isLoggedIn" :to="{ name: 'login' }" class="text-xs text-zinc-500 dark:text-zinc-300 underline">
            Sign in
          </RouterLink>
          <button v-else type="button" class="text-xs text-zinc-500 dark:text-zinc-300 underline" @click="onLogout">
            Sign out
          </button>
        </div>
      </div>
    </header>
    <SyncIssues v-if="auth.isLoggedIn && showIssues" @close="showIssues = false" />
    <RouterView />
  </div>
</template>
