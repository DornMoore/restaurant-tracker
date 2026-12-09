import { liveQuery } from 'dexie'
import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue'

/**
 * Reactive result of a Dexie query; re-runs whenever any table the query
 * reads changes. Unsubscribes when the calling scope/component is disposed.
 */
export function useLive<T>(query: () => Promise<T>, initial: T): Ref<T> {
  const data = ref(initial) as Ref<T>
  const subscription = liveQuery(query).subscribe({
    next: (value) => {
      data.value = value
    },
    error: (err) => {
      console.error('useLive query failed', err)
    },
  })
  if (getCurrentScope()) onScopeDispose(() => subscription.unsubscribe())
  return data
}
