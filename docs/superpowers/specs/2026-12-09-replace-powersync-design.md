# Replace PowerSync with a self-built offline layer — design

Date: 2026-12-09. Status: draft, awaiting approval. Nothing has been built.

## Intent and why

Restaurant Tracker is a personal app used by two accounts (the owner and Sara, per
PRD.md "Who uses it"). Its sync engine, PowerSync Cloud on a free instance, was
deprovisioned for inactivity and the app went "Offline" with no data. Supabase (Auth,
Postgres, Storage) never went down. The owner wants to stop depending on a free service
that switches itself off when usage is low, without taking on new cost, and without
losing the thing PowerSync provided: the app must keep working with no signal and catch
up later (PRD.md: save a note in a restaurant or parking garage with zero bars).

So: remove PowerSync entirely; keep Supabase as the source of truth; build a small
offline-first data layer and sync step inside the app.

## Goals

- Full offline use: read, add, edit and delete restaurants, visits, tags and review
  links with no connection. Changes upload automatically when back online.
- Two accounts see the same shared data; a change made on one device shows up on the
  others after their next sync.
- No new always-on or idle-expiring service. Runtime dependencies stay: Supabase
  (existing) and Vercel static hosting (existing).
- Screens behave and look as they do today. The header still shows a sync status.
- No Postgres schema changes are required.

## Non-goals

- No move to Azure or any other host, and no change to Supabase Auth, Postgres or
  Storage.
- No live push of other people's changes (no Supabase Realtime). Changes arrive on the
  next sync.
- No merge UI and no per-user data partitioning (PRD: "no fancy permissions").
- Photos still upload directly to Storage and need a connection to upload. That is how
  it works today and is unchanged.

## Anti-goals (a failure even if it technically works)

- Silently losing an edit made offline, or overwriting someone else's edit to a
  different field of the same record.
- A stuck upload queue where one bad change blocks everything behind it (this has
  happened before; see the comment in SupabaseConnector.ts about FATAL_RESPONSE_CODES
  and migration 0003).
- Duplicate rows after a retry, or a deleted row coming back.
- Being bounced to the login screen just because the phone has no signal.
- A console flooded with repeating errors when signed out or offline.

## Constraints

- Vue 3 + Vite + TypeScript static site on Vercel; pushes to `main` deploy straight to
  production (memory note), so the work happens on a branch and is checked on a Vercel
  preview before merging.
- Existing client-generated UUID ids stay; Postgres column types stay.
- Tiny data (four tables, a few hundred rows at most), which is what makes a simple full
  re-download acceptable.

## Approaches considered

- **A. Local SQLite in the browser plus custom sync.** Would keep most of the ~35 raw
  SQL calls. Rejected: the browser SQLite layer (WebAssembly and its storage) is the
  fragile part PowerSync was hiding, and it would be hard to debug on a phone.
- **B. IndexedDB store (Dexie) plus an upload queue and a re-download step.** *Chosen by
  the owner.* Built into every browser, live queries for reactive screens, and the data
  is small enough to do list math in JavaScript. Costs a rewrite of the ~35 SQL call
  sites into plain functions.
- **C. A caching library (TanStack Query) with persisted offline mutations.** Least
  custom code, but weaker control over showing pending edits and merging them with
  downloaded rows. Rejected.

## Design (approach B)

### Local store

A Dexie database holding `restaurants`, `visits`, `tags` and `review_links` keyed by
`id`, plus an `outbox` table (auto-increment sequence number, table, operation, row id,
changed fields, created time). Values use real types (number, boolean) matching
Postgres, which removes the 0/1 integer mismatch class of bug behind migration 0003.

### Data functions replacing raw SQL

A small module of plain functions used by the views, for example add restaurant, update
restaurant fields, log/edit/delete visit, add/edit/delete tag, add/edit/delete review
link, delete restaurant (removing its children locally too). Every write updates the
local store and appends to the outbox in one transaction, then nudges the sync step.

Reads use Dexie live queries wrapped in a small composable so views update on their own,
replacing `useQuery`. Today's SQL logic moves to JavaScript:

- Restaurant list rows: average rating, last visit date, visit count, the most recent
  visit's "wouldn't go back" flag, and distance. Sort order is kept exactly: distance
  bucketed to 0.5 mile, unknown distance last, then average rating descending.
- Tag links (tag joined to its visit's restaurant), distinct tag labels, "same
  Mapbox id already exists" lookup, and the name search in LogVisitPicker (most recently
  visited first, limit 5).

### Sync step

Runs only when signed in and online. Triggers: app start after sign-in, the browser
`online` event, the tab becoming visible, shortly after any local write, and a periodic
timer. One run at a time.

1. **Upload.** Send outbox entries in order using the existing Supabase calls: create
   becomes an upsert, edit sends only the changed fields, delete deletes. On success
   remove the entry. Permanent errors (Postgres classes 22, 23, 42, with the error code
   preserved on the thrown error) are discarded with a warning so they cannot jam the
   queue; temporary errors stop the run and retry later with backoff.
2. **Download.** Fetch all four tables. For each row, apply it locally unless that row
   still has pending outbox entries (local changes win until uploaded). Remove local rows
   that no longer exist remotely unless they are pending creates.

**Permanent errors never silently delete work.** *(Claude's call.)* When an upload hits a
permanent error, that entry and every queued entry that depends on its row (children of
a restaurant or visit) move to a "stuck" state instead of being deleted. The sync step
skips stuck entries, and the download step never removes a local row that has stuck
entries. The status indicator shows "N changes couldn't be saved", and tapping it lists
them with an option to retry or discard each one. This keeps the anti-goal (no silent
loss) even when a restaurant create is rejected and its visits, tags and links would
otherwise vanish on the next download.

Conflict rule: edits are field-level, so two people changing different fields of one
record both survive; two people changing the same field means the last upload wins.
This is the existing accepted risk from PRD.md.

### Auth and session

Keep Supabase Auth and the persisted session. Split the auth pieces (init, login,
logout, session) out of the connector; remove `fetchCredentials` and the PowerSync
wiring. The router guard and auth store keep working. The app must open and work offline
using the stored session, even if the access token has expired while offline.

**Logout.** *(Claude's call.)* Logging out keeps the local data and the outbox, because
wiping would lose waiting edits. Both accounts share all data under the same access
rules, so a different account signing in on the same device uploads the waiting entries
without harm. Local data is cleared only by an explicit "reset local data" action, which
warns first if the outbox is not empty. Sync does not run while signed out.

### Status indicator

Replace PowerSync's `useStatus` in App.vue and RestaurantDetailView.vue with the sync
step's own state: Synced, Syncing…, Offline, and a count of changes waiting to upload.

### Removal and cleanup

Remove `@powersync/web` and `@powersync/vue`, `src/lib/powersync/` (schema becomes
local-store types), `powersync/sync-streams.yaml`, the `VITE_POWERSYNC_URL` variable
(Vercel and `.env.example`; the owner edits `.env.local` themselves), and the README and
PRD sections about PowerSync. A migration dropping the `powersync` publication and
resetting replica identity is optional and can be left out. Add `dexie`.

### Cutover and rollout

Supabase is the source of truth, so the first launch of the new version on each device
starts empty and downloads everything. Before the new version goes live, each device
should show "Synced" under PowerSync so no waiting edits are stranded in PowerSync's
local queue. Build on a branch, check on a Vercel preview with real use including
airplane mode on the phone, then merge.

**Test data safety.** *(Claude's call.)* There is only one Supabase project, so the
Vercel preview talks to the real data. Before testing, export the four tables from the
Supabase dashboard as a backup. During testing use clearly named test restaurants
(for example "ZZ test") and delete them afterwards, rather than editing real records.
No separate staging project is created.

## Known limits (accepted)

- Full re-download each sync is fine at this size; Supabase returns at most 1000 rows
  per request by default, so downloads must page if any table ever approaches that.
- No live updates between the two accounts until the next sync trigger.

## Left to the builder

File layout and names, Dexie schema and index details, the composable's design, exact
sync timing and backoff values, how offline session handling is implemented, how
discarded changes are surfaced to the user, whether to add automated tests (and a test
runner) for the outbox and reconcile logic, and the order of the rewrite across the four
affected files (RestaurantsView, RestaurantDetailView, LogVisitPicker, photoUpload).
