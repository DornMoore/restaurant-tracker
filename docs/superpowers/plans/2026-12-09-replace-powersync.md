# Replace PowerSync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove PowerSync and replace it with an IndexedDB (Dexie) local store, an upload queue and a re-download sync step, keeping Supabase for auth, Postgres and photo storage.

**Architecture:** Views read and write through small data functions backed by a Dexie database. Every write also appends to an `outbox` table. A sync engine uploads the outbox through Supabase's API in order, then re-downloads all four tables and reconciles them, never touching rows that still have waiting entries. Permanent upload errors park entries (and their dependents) as "stuck" instead of deleting them.

**Tech Stack:** Vue 3, Vite, TypeScript, Pinia, vue-router, `@supabase/supabase-js`, `dexie` (new), `vitest` + `fake-indexeddb` (new, dev only).

**Spec:** `docs/superpowers/specs/2026-12-09-replace-powersync-design.md`

## Global Constraints

- No Postgres schema changes. Postgres column types stay; ids stay client-generated UUIDs (`crypto.randomUUID()`).
- Offline: read, add, edit and delete restaurants, visits, tags and review links with no connection; changes upload automatically later.
- Field-level edits: an edit uploads only the changed fields (plus `updated_at` where the table has it). Same field edited by two people: last upload wins.
- Permanent Postgres errors are classes 22, 23 and 42 (regexes `/^22...$/`, `/^23...$/`, `/^42...$/`), tested against the Postgres error `code`, which must survive on the error object. These park entries as stuck and never delete work. Everything else (network, 401, 5xx) is temporary: stop the run and retry later.
- Logging out keeps local data and the outbox. Local data is cleared only by an explicit "reset local data" action that warns first if the outbox is not empty. Sync does not run while signed out.
- The app must open and work offline using the stored session, even if its access token has expired.
- Order of sync: upload first, then download. A temporary error during upload skips the download.
- Supabase returns at most 1000 rows per request: downloads must page.
- Photos still upload straight to Storage and need a connection; the "(needs a connection)" hint stays.
- Pushes to `main` deploy to production on Vercel. All work happens on branch `replace-powersync`; never push `main`.
- No new always-on or idle-expiring services; `VITE_POWERSYNC_URL` is removed from `.env.example` and Vercel. Do not edit `.env.local` (the owner does that).

## Review Focus

1. Offline with an expired access token must not bounce to the login screen (Task 4).
2. Replaying an upload after a crash between "Supabase accepted it" and "entry removed" must not error or duplicate (Task 3).
3. Two sync triggers at once (online event plus timer) must run one sync, not two (Task 3).
4. A table with more than 1000 rows must download completely (Task 3).
5. A rejected restaurant create must leave its visits, tags and links on the device, flagged, not vanish on the next download (Task 3).

---

### Task 1: Branch, tooling, local store, and write functions

**Files:**
- Create: `src/lib/data/types.ts`, `src/lib/data/db.ts`, `src/lib/data/repo.ts`
- Test: `src/lib/data/repo.test.ts`
- Modify: `package.json` (add `dexie`; dev `vitest`, `fake-indexeddb`; script `"test": "vitest run"`), `vite.config.ts` (import `defineConfig` from `vitest/config`; add `test: { environment: 'node', setupFiles: ['fake-indexeddb/auto'] }`; keep everything else for now)

**Interfaces:**
- Produces (`types.ts`): `TableName = 'restaurants' | 'visits' | 'tags' | 'review_links'`; `RestaurantRecord` (every column in `src/lib/powersync/schema.ts`, nullable ones as `T | null`, `status: 'want_to_try' | 'been_there'`, `latitude`/`longitude` as `number | null`); `VisitRecord` (`rating: number | null`, `wouldnt_go_back: boolean`); `TagRecord`; `ReviewLinkRecord`; `OutboxEntry = { seq?: number; table: TableName; op: 'put' | 'patch' | 'delete'; rowId: string; fields?: Record<string, unknown>; state: 'pending' | 'stuck'; error?: string; createdAt: string }`.
- Produces (`db.ts`): `db` (Dexie database `restaurant-tracker`) with tables `restaurants`, `visits`, `tags`, `review_links` (primary key `id`; indexes on `restaurant_id` for visits, tags, review_links, and `visit_id` for tags, `mapbox_id` for restaurants) and `outbox` (auto-increment `seq`, indexes `state`, `rowId`).
- Produces (`repo.ts`), all returning `Promise`: `createRestaurant(input: NewRestaurant): Promise<string>` (`NewRestaurant` = any restaurant fields except `id`/`created_at`/`updated_at`, `name` required; status defaults `'want_to_try'`); `updateRestaurant(id: string, fields: Partial<Omit<RestaurantRecord, 'id' | 'created_at'>>): Promise<void>`; `deleteRestaurant(id: string): Promise<void>`; `logVisit(restaurantId: string, input: { visit_date: string; items_ordered: string; rating: number | null; notes: string; wouldnt_go_back: boolean }): Promise<string>`; `updateVisit(id, fields)`; `deleteVisit(id)`; `addTag(input: { label: string; restaurantId?: string; visitId?: string }): Promise<string>`; `updateTag(id, fields: { label: string })`; `deleteTag(id)`; `addReviewLink(input: { restaurantId: string; label: string; url: string }): Promise<string>`; `updateReviewLink(id, fields: { label: string; url: string })`; `deleteReviewLink(id)`; `setWriteListener(fn: (() => void) | null): void` (called after every successful write commit).

- [ ] **Step 1: Create the branch and install tooling.** Run `git switch -c replace-powersync`, then `npm install dexie` and `npm install -D vitest fake-indexeddb`. Add the `test` script and vitest config described above. Run `npm run test` — expect "No test files found".
- [ ] **Step 2: Write failing tests in `src/lib/data/repo.test.ts`** (clear `db` tables in `beforeEach`):
  - `createRestaurant` stores the row (status `'want_to_try'`, ISO `created_at` equal to `updated_at`) and appends exactly one outbox entry `{op:'put', table:'restaurants', rowId:id, state:'pending'}` whose `fields` contain the full row.
  - `updateRestaurant(id, {phone:'1'})` appends `{op:'patch', fields:{phone:'1', updated_at:<ISO>}}` and nothing else in `fields`.
  - `logVisit` on a `want_to_try` restaurant stores the visit (`wouldnt_go_back` boolean), appends a visit `put` then a restaurant `patch` `{status:'been_there', updated_at}`; on a `been_there` restaurant appends only the visit `put`.
  - `deleteRestaurant` for a restaurant with one visit, one visit-tag, one restaurant-tag and one review link leaves all five tables empty for that id and appends deletes in this order: visit-tag, restaurant-tag, review link, visit, restaurant (children before parents).
  - `deleteVisit` deletes its tags first, then the visit.
  - Atomicity: when the outbox write is forced to throw (stub `db.outbox.add`), the row write is rolled back.
  - `setWriteListener` callback fires once per successful write and not after a failed one.
- [ ] **Step 3: Run `npm run test`** — expect FAIL (modules missing).
- [ ] **Step 4: Implement `types.ts`, `db.ts`, `repo.ts`.** Each write runs in one Dexie `'rw'` transaction over the touched tables plus `outbox`. `fields` for `patch` entries holds only the supplied fields plus `updated_at` (not for tags/review links, which have no `updated_at`).
- [ ] **Step 5: Run `npm run test`** — expect all PASS.
- [ ] **Step 6: Commit** — `git add package.json package-lock.json vite.config.ts src/lib/data && git commit -m "feat: add local store and write functions with upload outbox"`.

### Task 2: Read model and live queries

**Files:**
- Create: `src/lib/data/listRows.ts`, `src/lib/data/useLive.ts`
- Test: `src/lib/data/listRows.test.ts`, `src/lib/data/useLive.test.ts`

**Interfaces:**
- Consumes: `RestaurantRecord`, `VisitRecord`, `TagRecord`, `db`, `createRestaurant` (Task 1).
- Produces (`listRows.ts`):
  - `ListRow = Pick<RestaurantRecord, 'id'|'name'|'cuisine'|'price_tier'|'status'|'latitude'|'longitude'|'location_label'|'photo_url'|'description'> & { avg_rating: number | null; last_visit_date: string | null; visit_count: number; last_wouldnt_go_back: boolean | null; distance_miles: number | null }`.
  - `buildListRows(restaurants: RestaurantRecord[], visits: VisitRecord[], here: { latitude: number; longitude: number } | null): ListRow[]`.
  - `buildTagLinks(tags: TagRecord[], visits: VisitRecord[]): { label: string; restaurant_id: string | null; visit_restaurant_id: string | null }[]`.
  - `distinctTagLabels(tags: TagRecord[]): string[]` (sorted, unique).
  - `searchExistingRestaurants(restaurants: RestaurantRecord[], visits: VisitRecord[], query: string, limit = 5): { id: string; name: string; status: string; last_visit_date: string | null }[]`.
- Produces (`useLive.ts`): `useLive<T>(query: () => Promise<T>, initial: T): Ref<T>` re-running on any change to the tables the query reads (Dexie `liveQuery`), unsubscribing when the calling component unmounts (no-op outside a component).

- [ ] **Step 1: Write failing tests in `listRows.test.ts`** pinning the behaviour of the SQL being replaced (see `RestaurantsView.vue` lines 87-116):
  - `avg_rating` is the mean of non-null ratings (null when none); `visit_count` counts visits; `last_visit_date` is the max `visit_date`.
  - `last_wouldnt_go_back` comes from the visit with the greatest `visit_date`, ties broken by greatest `created_at`; `null` when no visits.
  - Distance is haversine in miles with radius 3958.8 and degree factor 0.017453293; `null` when `here` is `null` or the restaurant has no coordinates. Assert a known pair, e.g. (0,0) to (0,1) ≈ 69.09 miles (±0.05).
  - Order: rows sorted by `Math.round(distance_miles / 0.5) * 0.5` ascending with unknown distance last, then `avg_rating` descending with null last. Case: two restaurants 1.0 and 1.1 miles away fall in the same 0.5-bucket, so the higher rating comes first; a restaurant with no coordinates comes after both.
  - `buildTagLinks`: a restaurant tag yields `{restaurant_id, visit_restaurant_id:null}`; a visit tag yields `{restaurant_id:null, visit_restaurant_id:<visit's restaurant>}`.
  - `searchExistingRestaurants`: case-insensitive substring match on name, ordered by `last_visit_date` descending with never-visited last, capped at `limit`.
- [ ] **Step 2: Write the failing test in `useLive.test.ts`:** `useLive(() => db.restaurants.toArray(), [])` starts as `[]`, then after `createRestaurant({name:'A'})` becomes length 1 (use `vi.waitFor`).
- [ ] **Step 3: Run `npm run test`** — expect these new tests FAIL.
- [ ] **Step 4: Implement `listRows.ts` and `useLive.ts`.** `useLive` subscribes with `liveQuery(query).subscribe(...)` and registers `onScopeDispose` for cleanup.
- [ ] **Step 5: Run `npm run test`** — expect all PASS.
- [ ] **Step 6: Commit** — `git add src/lib/data && git commit -m "feat: add list read model and live query composable"`.

### Task 3: Sync engine

**Files:**
- Create: `src/lib/sync/remote.ts`, `src/lib/sync/engine.ts`, `src/lib/sync/state.ts`
- Test: `src/lib/sync/engine.test.ts`, `src/lib/sync/remote.test.ts`

**Interfaces:**
- Consumes: `db`, `OutboxEntry`, `TableName`, `setWriteListener` (Task 1).
- Produces (`remote.ts`): `RemoteError = { message: string; code?: string; status?: number; network?: boolean }`; `Remote = { put(table: TableName, row: Record<string, unknown>): Promise<RemoteError | null>; patch(table: TableName, id: string, fields: Record<string, unknown>): Promise<RemoteError | null>; remove(table: TableName, id: string): Promise<RemoteError | null>; fetchAll(table: TableName): Promise<{ rows: Record<string, unknown>[]; error: RemoteError | null }> }`; `createSupabaseRemote(client: SupabaseClient, opts?: { pageSize?: number }): Remote` (`put` = `upsert`, `patch` = `update(...).eq('id')`, `remove` = `delete().eq('id')`; `fetchAll` pages with `.order('id').range(from, to)` in chunks of `pageSize` default 1000 until a short page; thrown fetch/network failures return `network: true`).
- Produces (`engine.ts`): `SyncResult = 'synced' | 'offline' | 'retry-later' | 'needs-signin'`; `runSync(remote: Remote): Promise<SyncResult>` (single-flight: a call while one is running returns that run's promise); `collectDependents(entries: OutboxEntry[], seedRowIds: string[]): Set<string>`; `retryStuck(seq: number): Promise<void>`; `discardStuck(seq: number): Promise<void>`.
- Produces (`state.ts`): `syncState = reactive({ status: 'idle' | 'syncing' | 'synced' | 'offline' | 'needs-signin', pending: number, stuck: number })`; `isOnline: Ref<boolean>` (tracks `online`/`offline` events); `startSyncLoop(remote: Remote, isSignedIn: () => boolean): void`; `stopSyncLoop(): void`; `requestSync(): void` (debounced about 1 s). The loop runs a sync at start, on `online`, on `visibilitychange` to visible, after each local write (via `setWriteListener`), and every 60 s; never while signed out or `!navigator.onLine`; keeps `pending`/`stuck` counts current from the outbox.

**Engine rules (the decisions the tests pin):**
- Upload walks `pending` entries in `seq` order. Success removes the entry. A `RemoteError` whose `code` matches a permanent class marks that entry `stuck` (with `error` message) and also marks `stuck` every pending entry whose `rowId` is in `collectDependents` (transitive: an entry depends on a stuck row if its `rowId` equals it, or its `fields.restaurant_id` / `fields.visit_id` equals it, repeated until no change); then continues with the remaining unrelated entries. Any other error stops the upload: `network` → return `'offline'`; `status` 401/403 → `'needs-signin'`; else `'retry-later'`. In all three, no download happens.
- Download runs only if upload finished without a temporary error. `protectedIds` = every `rowId` with any outbox entry (pending or stuck). For each table: remote rows are put locally unless `protectedIds` has the row's `id`; local rows absent remotely are deleted unless protected. Download errors return the same classification and change nothing.
- `retryStuck(seq)` sets the entry and its dependents back to `pending`. `discardStuck(seq)` removes the entry and its stuck dependents, and deletes the local row for each removed `put` entry (it never existed remotely); the next download then restores the remote version for rows from discarded `patch`/`delete` entries.

- [ ] **Step 1: Write failing tests in `engine.test.ts`** using an in-memory fake `Remote` that records calls and can be told to fail specific calls (clear `db` in `beforeEach`; seed via the Task 1 write functions):
  - Uploads in `seq` order (restaurant put, visit put, tag put) and leaves the outbox empty; `put` is called before dependent rows.
  - Replay safety (Review Focus 2): make the fake accept a `put` but throw before the entry is removed (simulate by running `runSync` twice with the entry re-added); the second run succeeds and the remote has one row.
  - Temporary error on the 2nd entry: 1st removed, 2nd and 3rd remain `pending`, result `'retry-later'`, `fetchAll` never called. A `network: true` error returns `'offline'`; `status: 401` returns `'needs-signin'`.
  - Permanent error `code: '23503'` on a visit `put`: that entry `stuck`; a tag `put` with `fields.visit_id` equal to that visit becomes `stuck` too; an unrelated restaurant `patch` still uploads.
  - Review Focus 5: after the stuck failure above, the download step does not delete the local visit or tag even though the remote has no such rows.
  - Download applies new remote rows, skips rows with a pending entry (local edit survives), deletes a local row missing remotely when it has no entry, keeps a local row missing remotely when it has a pending `put`.
  - Review Focus 3: two concurrent `runSync(remote)` calls result in the fake's `fetchAll('restaurants')` being called once.
  - `collectDependents` returns the transitive set (restaurant → visit → tag).
  - `retryStuck` returns the entry and dependents to `pending`; `discardStuck` removes them, deletes the local row for stuck `put` entries, and a following `runSync` restores a remote row for a discarded `patch`.
- [ ] **Step 2: Write failing tests in `remote.test.ts`** for Review Focus 4: a stub client whose `from(table).select('*').order('id').range(a, b)` serves 1000, then 5 rows, yields `rows.length === 1005` with `pageSize` default; and a `put` mapping returns the stub's error as a `RemoteError` keeping its `code`.
- [ ] **Step 3: Run `npm run test`** — expect these tests FAIL.
- [ ] **Step 4: Implement `remote.ts` and `engine.ts`** per the rules above. Keep `state.ts` for Step 6.
- [ ] **Step 5: Run `npm run test`** — expect engine and remote tests PASS.
- [ ] **Step 6: Implement `state.ts`** with the interface above, plus a test `state.test.ts` using fake timers and a fake remote: after `requestSync()` called 3 times within 100 ms the fake is called once; with `isSignedIn` returning false nothing runs; with `navigator.onLine` false nothing runs.
- [ ] **Step 7: Run `npm run test`** — expect all PASS.
- [ ] **Step 8: Commit** — `git add src/lib/sync && git commit -m "feat: add sync engine with stuck-entry handling"`.

### Task 4: Auth service with offline-tolerant session

**Files:**
- Create: `src/lib/auth/session.ts`, `src/lib/auth/authService.ts`
- Test: `src/lib/auth/session.test.ts`
- Modify: `src/stores/auth.ts`, `src/router/index.ts`

**Interfaces:**
- Produces (`session.ts`): `resolveSession(getSession: () => Promise<{ data: { session: Session | null }; error: unknown }>, storage: Pick<Storage, 'length' | 'key' | 'getItem'>, isOnline: () => boolean): Promise<Session | null>`.
- Produces (`authService.ts`): `supabase: SupabaseClient` (created from `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`, `persistSession: true`, `autoRefreshToken: true`); `authReady: Promise<void>` (starts at module load); `getCurrentSession(): Session | null`; `login(email: string, password: string): Promise<void>`; `logout(): Promise<void>` (signs out Supabase only; local data and outbox untouched); `onAuthChange(cb: (s: Session | null) => void): () => void`.
- Consumes: nothing from earlier tasks.

- [ ] **Step 1: Write failing tests in `session.test.ts`** (Review Focus 1):
  - `getSession` returns a session → that session is returned.
  - `getSession` returns `null` with an error, `isOnline()` false, and `storage` holds key `sb-abc-auth-token` with JSON `{access_token, refresh_token, expires_at: <past>, user:{id}}` → returns that stored object.
  - `getSession` returns `null`, `isOnline()` true → `null` (a real sign-out must still sign you out).
  - `getSession` throws, offline, valid stored token → the stored session.
  - Stored value is malformed JSON or lacks `user` → `null`.
- [ ] **Step 2: Run `npm run test`** — expect FAIL.
- [ ] **Step 3: Implement `session.ts`** (scan storage keys matching `/^sb-.+-auth-token$/`) and **`authService.ts`**. The module-level `authReady` loads the session through `resolveSession` using `supabase.auth.getSession`, `window.localStorage` and `navigator.onLine`; `onAuthStateChange` keeps the current session updated and notifies listeners.
- [ ] **Step 4: Switch `stores/auth.ts` and `router/index.ts`** to import from `authService` (`authReady`, `getCurrentSession`, `login`, `logout`, `onAuthChange`) instead of `supabaseConnector`; behaviour unchanged (guard still sends signed-out visitors to `login`). Keep `logout` not clearing local data.
- [ ] **Step 5: Run `npm run test`** — expect PASS. Run `npx vue-tsc -b` — expect no errors in these files (other files still import PowerSync and still compile).
- [ ] **Step 6: Commit** — `git add src/lib/auth src/stores/auth.ts src/router/index.ts && git commit -m "feat: add auth service that tolerates offline sessions"`.

### Task 5: Restaurants list and picker on the new store

**Files:**
- Modify: `src/views/RestaurantsView.vue`, `src/components/LogVisitPicker.vue`, and any component type that read `last_wouldnt_go_back` as a number (found via `npx vue-tsc -b`)

**Interfaces:**
- Consumes: `useLive`, `buildListRows`, `buildTagLinks`, `searchExistingRestaurants`, `createRestaurant`, `db` (Tasks 1-2).

- [ ] **Step 1: In `RestaurantsView.vue`** replace the two `useQuery` calls with `useLive(() => db.restaurants.toArray(), [])`, the same for visits and tags, and compute `restaurants` as `computed(() => buildListRows(allRestaurants.value, allVisits.value, here.value))` and `tagLinks` via `buildTagLinks`. Remove the positional-params computed and the long SQL comment. Update `RestaurantRow`'s `last_wouldnt_go_back` to `boolean | null` and `mapPlaces` to use it directly.
- [ ] **Step 2: In `onPick()`** replace the `mapbox_id` lookup with `db.restaurants.where('mapbox_id').equals(p.place.mapboxId).first()` and both inserts with `createRestaurant({...})` (same fields as today, status left to the default), then navigate with the returned id as before.
- [ ] **Step 3: In `LogVisitPicker.vue`** replace the `getAll` SQL with `searchExistingRestaurants` over `db.restaurants.toArray()` and `db.visits.toArray()`; remove the `usePowerSync` import.
- [ ] **Step 4: Verify.** Run `npx vue-tsc -b` — expect no errors from these files (resolve any `wouldnt_go_back` boolean/number mismatches it reports in components). Run `npm run test` — PASS.
- [ ] **Step 5: Commit** — `git add src && git commit -m "feat: move restaurants list and picker to the local store"`.

### Task 6: Restaurant detail and photo upload on the new store

**Files:**
- Modify: `src/views/RestaurantDetailView.vue`, `src/lib/photoUpload.ts`

**Interfaces:**
- Consumes: `useLive`, `db`, `distinctTagLabels`, all `repo.ts` functions, `isOnline` (Task 3), `supabase` (Task 4).
- Produces: `uploadRestaurantPhoto(restaurantId: string, file: File): Promise<string>` (no database argument).

- [ ] **Step 1: Replace the five `useQuery` calls** with `useLive` over Dexie: restaurant by id (`restaurantRows` becomes `[row]` or `[]`; keep the computed `restaurant`), visits by `restaurant_id` sorted by `visit_date` descending, restaurant tags, all tag labels via `distinctTagLabels`, review links by `restaurant_id` sorted by `created_at`.
- [ ] **Step 2: Replace each `powerSync.value.execute` call** with the matching `repo.ts` function: `logVisit`, `updateVisit` (store `rating: editRating || null` and boolean `wouldnt_go_back`), `deleteVisit`, `addTag`, `updateTag`, `deleteTag`, `updateRestaurant` (same fields as the current `saveRestaurant`), `addReviewLink`, `updateReviewLink`, `deleteReviewLink`, `deleteRestaurant`. Keep every confirmation, error message and `?new=1` auto-edit behaviour.
- [ ] **Step 3: Replace `useStatus`** with `isOnline`: the photo input is disabled and the hint shown when `!isOnline.value`.
- [ ] **Step 4: Update `photoUpload.ts`** to use `supabase` from `authService`, drop the PowerSync type import and comment, and set the URL with `updateRestaurant(restaurantId, { photo_url })`. Update the call in `onPhotoSelected` to `uploadRestaurantPhoto(props.id, file)`.
- [ ] **Step 5: Verify.** `npx vue-tsc -b` — no errors from these files; `npm run test` — PASS.
- [ ] **Step 6: Commit** — `git add src && git commit -m "feat: move restaurant detail and photo upload to the local store"`.

### Task 7: App shell — start sync, status indicator, stuck-changes panel

**Files:**
- Create: `src/components/SyncIssues.vue`
- Modify: `src/App.vue`, `src/main.ts`, `src/stores/auth.ts` (add `resetLocalData()` action if placed there)
- Create (if needed): `src/lib/data/reset.ts` exporting `resetLocalData(options?: { force?: boolean }): Promise<'reset' | 'blocked'>` — clears the four tables and outbox, returns `'blocked'` when the outbox is non-empty and `force` is not set.
- Test: `src/lib/data/reset.test.ts`

**Interfaces:**
- Consumes: `syncState`, `startSyncLoop`, `stopSyncLoop`, `requestSync`, `createSupabaseRemote`, `retryStuck`, `discardStuck` (Task 3); `supabase`, `onAuthChange`, `getCurrentSession` (Task 4); `db`.

- [ ] **Step 1: Write failing tests in `reset.test.ts`:** with an empty outbox `resetLocalData()` empties all tables and returns `'reset'`; with a pending entry it returns `'blocked'` and changes nothing; with `{ force: true }` it clears everything.
- [ ] **Step 2: Run `npm run test`** — expect FAIL; implement `reset.ts`; run again — PASS.
- [ ] **Step 3: Update `main.ts`** to drop `powerSyncPlugin`. **Update `App.vue`:** remove `useStatus`/`initPowerSync`; when a session exists call `startSyncLoop(createSupabaseRemote(supabase), () => !!getCurrentSession())`, and `stopSyncLoop()` on sign-out. Replace the header label with: `Offline` (grey) when `syncState.status === 'offline'`, `Syncing…` while syncing, `Synced` (green) when idle with nothing waiting, `N waiting` when `syncState.pending > 0`, `Sign in again` linking to `login` when `needs-signin`; show `N couldn't be saved` (red, a button toggling `SyncIssues`) when `syncState.stuck > 0`. No PowerSync console errors may remain.
- [ ] **Step 4: Create `SyncIssues.vue`:** lists stuck entries from a `useLive` query (table, row id or readable label, error text) each with Retry (`retryStuck`) and Discard (`discardStuck`, with a click-to-confirm like `deleteRestaurant`). Add a "Reset local data" button that calls `resetLocalData()` and, on `'blocked'`, shows a warning with a second confirm that calls it with `force: true`.
- [ ] **Step 4a: Verify.** `npx vue-tsc -b` — no errors; `npm run test` — PASS.
- [ ] **Step 5: Commit** — `git add src && git commit -m "feat: start sync after sign-in with status and stuck-changes panel"`.

### Task 8: Remove PowerSync and update docs

**Files:**
- Delete: `src/lib/powersync/` (all files), `powersync/sync-streams.yaml`
- Modify: `package.json` (remove `@powersync/web`, `@powersync/vue`), `vite.config.ts` (remove `optimizeDeps.exclude` for PowerSync and fix the workbox comment), `.env.example` (remove `VITE_POWERSYNC_URL`), `README.md`, `PRD.md`, comments mentioning PowerSync in `src/` (find with `grep -ri powersync src`)

- [ ] **Step 1:** Confirm nothing imports `src/lib/powersync` (`grep -r "lib/powersync" src` returns nothing), then delete the folder and `powersync/`, and run `npm uninstall @powersync/web @powersync/vue`.
- [ ] **Step 2:** Clean `vite.config.ts` and `.env.example`; update README setup (drop the "PowerSync instance" step, the `VITE_POWERSYNC_URL` line and the structure entries) and add a short "How sync works" section matching the spec. Add one line to PRD.md noting sync now runs in-app. Remove stale PowerSync comments in `src/`.
- [ ] **Step 3: Verify.** `grep -ri powersync src package.json vite.config.ts .env.example` returns nothing; `npm run build` completes with no type errors; `npm run test` — PASS.
- [ ] **Step 4: Commit** — `git add -A && git commit -m "chore: remove PowerSync and update docs"`.

### Task 9: Check on a Vercel preview (needs the owner)

This task touches real shared data and needs a push of the branch, so ask the owner before starting and again before pushing.

- [ ] **Step 1: Back up first.** The owner exports `restaurants`, `visits`, `tags`, `review_links` as CSV from the Supabase dashboard (Table Editor → Export).
- [ ] **Step 2: Confirm every device shows "Synced"** under the current production build before switching, so no edits are stranded in PowerSync's local queue.
- [ ] **Step 3: With permission, push `replace-powersync`** (never `main`) and open the Vercel preview URL. Remove `VITE_POWERSYNC_URL` from the Vercel preview environment if present.
- [ ] **Step 4: Run this checklist on the preview** using only records named "ZZ test", deleting them afterwards:
  - Sign in; the header reaches "Synced" and all existing restaurants appear.
  - Turn on airplane mode; the header shows "Offline"; add "ZZ test", log a visit, add a tag and a review link; reload the page and sign-in persists, data present.
  - Leave airplane mode; the header shows "N waiting" then "Synced"; confirm the rows exist in the Supabase Table Editor.
  - On a second device, the new rows appear after reopening the app or switching back to its tab.
  - Delete "ZZ test" offline, reconnect, and confirm it is gone in Supabase and on the second device.
  - Sign out and back in with items waiting: the waiting count survives.
- [ ] **Step 5: Report results.** Merge only after the owner approves (pushes to `main` deploy to production).
