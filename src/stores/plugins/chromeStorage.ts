import type { PiniaPluginContext, StateTree } from 'pinia'
import { watch } from 'vue'

const STORAGE_PREFIX = 'orangesidebar_'
const STREAMING_SAVE_INTERVAL_MS = 300
const MAX_PENDING_SELF_SNAPSHOTS = 50

/**
 * Keys that should NOT be persisted (runtime-only state)
 * These are transient states that shouldn't survive a page reload
 */
const EXCLUDED_KEYS: Record<string, string[]> = {
  chat: ['currentSessionId', 'isStreaming', 'abortController', 'streamingSessions'],
  settings: ['isLoadingModels', 'mcpServerLoading'],
}

const hydrationPromises = new Map<string, Promise<void>>()

export function waitForStoreHydration(storeId: string): Promise<void> {
  return hydrationPromises.get(storeId) ?? Promise.resolve()
}

/**
 * Filter out non-serializable or transient state
 */
function filterState(storeId: string, state: StateTree): Partial<StateTree> {
  const excludedKeys = EXCLUDED_KEYS[storeId] || []
  const filtered: Partial<StateTree> = {}

  for (const key in state) {
    if (!excludedKeys.includes(key)) {
      filtered[key] = state[key]
    }
  }

  return filtered
}

/**
 * Chrome Storage sync plugin for Pinia
 * Automatically syncs store state with chrome.storage.local
 */
export function chromeStoragePlugin({ store }: PiniaPluginContext) {
  const storageKey = `${STORAGE_PREFIX}${store.$id}`
  let suppressSaves = 0
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  const pendingSelfSnapshots: string[] = []

  function serializeState(state: StateTree): string | null {
    try {
      return JSON.stringify(filterState(store.$id, state))
    } catch {
      return null
    }
  }

  function serializeFilteredState(): string | null {
    return serializeState(store.$state)
  }

  let lastSavedSnapshot: string | null = serializeFilteredState()

  let resolveHydration!: () => void
  const hydrationPromise = new Promise<void>((resolve) => {
    resolveHydration = resolve
  })
  hydrationPromises.set(store.$id, hydrationPromise)

  function withSuppressedSave(fn: () => void) {
    suppressSaves += 1
    try {
      fn()
    } finally {
      // Ensure any reactive watchers triggered by $patch don't immediately write back to storage
      setTimeout(() => {
        suppressSaves = Math.max(0, suppressSaves - 1)
      }, 0)
    }
  }

  function isStoreStreamingLocally(): boolean {
    if (store.$id !== 'chat') return false
    const streamingSessions = store.$state.streamingSessions as Record<string, boolean> | undefined
    return !!streamingSessions && Object.keys(streamingSessions).length > 0
  }

  function clearSaveTimer() {
    if (saveTimer !== null) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
  }

  function recordSelfSnapshot(serialized: string) {
    pendingSelfSnapshots.push(serialized)
    if (pendingSelfSnapshots.length > MAX_PENDING_SELF_SNAPSHOTS) {
      pendingSelfSnapshots.shift()
    }
  }

  function consumeSelfSnapshot(incoming: string): boolean {
    const idx = pendingSelfSnapshots.indexOf(incoming)
    if (idx !== -1) {
      pendingSelfSnapshots.splice(idx, 1)
      return true
    }
    return incoming === lastSavedSnapshot
  }

  function flushSave() {
    clearSaveTimer()
    const filteredState = filterState(store.$id, store.$state)
    try {
      const serialized = JSON.stringify(filteredState)
      if (serialized === lastSavedSnapshot) return
      lastSavedSnapshot = serialized
      recordSelfSnapshot(serialized)
      chrome.storage.local.set({ [storageKey]: JSON.parse(serialized) })
    } catch (error) {
      console.warn(`Failed to save state for store "${store.$id}":`, error)
    }
  }

  function scheduleSave(delayMs: number) {
    if (delayMs <= 0) {
      flushSave()
      return
    }
    if (saveTimer === null) {
      saveTimer = setTimeout(() => {
        flushSave()
      }, delayMs)
    }
  }

  // Load initial state from Chrome storage
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    chrome.storage.local.get(storageKey, (result) => {
      try {
        if (result[storageKey]) {
          withSuppressedSave(() => {
            const filteredState = filterState(store.$id, result[storageKey] as StateTree)
            store.$patch(filteredState)
            lastSavedSnapshot = serializeFilteredState()
          })
        } else {
          lastSavedSnapshot = serializeFilteredState()
        }
      } catch (error) {
        console.warn(`Failed to restore state for store "${store.$id}":`, error)
      } finally {
        resolveHydration()
      }
    })

    // Sync updates across extension contexts (e.g. settings page <-> sidepanel)
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return
      const change = changes[storageKey]
      if (!change?.newValue) return

      const filteredState = filterState(store.$id, change.newValue as StateTree)
      const incomingSerialized = serializeState(filteredState)

      // Ignore async echoes of our own writes so rapid streaming updates never get rewound
      if (incomingSerialized !== null && consumeSelfSnapshot(incomingSerialized)) {
        return
      }

      // Never overwrite an active local stream or pending local flush with remote snapshots
      if (isStoreStreamingLocally() || saveTimer !== null) {
        return
      }

      try {
        withSuppressedSave(() => {
          store.$patch(filteredState)
          lastSavedSnapshot = serializeFilteredState()
        })
      } catch (error) {
        console.warn(`Failed to sync state for store "${store.$id}":`, error)
      }
    })

    // Watch for state changes and sync to Chrome storage
    watch(
      () => store.$state,
      () => {
        if (suppressSaves > 0) return
        if (isStoreStreamingLocally()) {
          scheduleSave(STREAMING_SAVE_INTERVAL_MS)
        } else {
          flushSave()
        }
      },
      { deep: true }
    )

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => {
        if (saveTimer !== null) {
          flushSave()
        }
      })
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden' && saveTimer !== null) {
          flushSave()
        }
      })
    }
  } else {
    resolveHydration()
  }
}
