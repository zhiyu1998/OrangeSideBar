export interface TabSessionRecord {
  lastPageKey: string | null
  pendingSessionId?: string | null
  pageSessions: Record<string, string>
  updatedAt: number
}

export interface WindowTabSessionState {
  version: 2
  tabs: Record<string, TabSessionRecord>
}

export const MAX_TABS_PER_WINDOW = 100
export const MAX_PAGES_PER_TAB = 20

export function createEmptyWindowTabSessionState(): WindowTabSessionState {
  return {
    version: 2,
    tabs: {},
  }
}

function getOrCreateTabRecord(state: WindowTabSessionState, tabId: number): TabSessionRecord {
  const key = String(tabId)
  let record = state.tabs[key]
  if (!record) {
    record = {
      lastPageKey: null,
      pendingSessionId: null,
      pageSessions: {},
      updatedAt: Date.now(),
    }
    state.tabs[key] = record
  }
  return record
}

function prunePagesForRecord(record: TabSessionRecord, keepPageKey?: string | null): void {
  const keys = Object.keys(record.pageSessions)
  while (keys.length > MAX_PAGES_PER_TAB) {
    const evictIndex = keys.findIndex((key) => key !== keepPageKey)
    const keyToDelete = evictIndex === -1 ? keys[0] : keys[evictIndex]
    if (!keyToDelete) break
    delete record.pageSessions[keyToDelete]
    const removedIdx = keys.indexOf(keyToDelete)
    if (removedIdx !== -1) {
      keys.splice(removedIdx, 1)
    }
  }
}

function pruneTabsInState(state: WindowTabSessionState, keepTabKey?: string): void {
  const entries = Object.entries(state.tabs)
  if (entries.length <= MAX_TABS_PER_WINDOW) {
    return
  }

  entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt)
  let remaining = entries.length
  for (const [tabKey] of entries) {
    if (remaining <= MAX_TABS_PER_WINDOW) break
    if (tabKey === keepTabKey) continue
    delete state.tabs[tabKey]
    remaining -= 1
  }
}

function isRecordEmpty(record: TabSessionRecord): boolean {
  return Object.keys(record.pageSessions).length === 0 && !record.pendingSessionId
}

export function bindTabPageSession(
  state: WindowTabSessionState,
  tabId: number,
  pageKey: string | null,
  sessionId: string
): void {
  const tabKey = String(tabId)
  const record = getOrCreateTabRecord(state, tabId)
  record.updatedAt = Date.now()

  if (pageKey) {
    record.lastPageKey = pageKey
    // Re-insert so insertion order reflects recency for per-tab LRU eviction
    if (Object.prototype.hasOwnProperty.call(record.pageSessions, pageKey)) {
      delete record.pageSessions[pageKey]
    }
    record.pageSessions[pageKey] = sessionId
    record.pendingSessionId = null
    prunePagesForRecord(record, pageKey)
  } else {
    record.pendingSessionId = sessionId
  }

  pruneTabsInState(state, tabKey)
}

export function unbindTabPageSession(
  state: WindowTabSessionState,
  tabId: number,
  pageKey: string | null
): void {
  const tabKey = String(tabId)
  const record = state.tabs[tabKey]
  if (!record) return

  record.pendingSessionId = null
  if (pageKey) {
    delete record.pageSessions[pageKey]
    record.lastPageKey = pageKey
  } else if (record.lastPageKey) {
    delete record.pageSessions[record.lastPageKey]
  }
  record.updatedAt = Date.now()

  if (isRecordEmpty(record)) {
    delete state.tabs[tabKey]
  }
}

export function resolveSessionForTab(
  state: WindowTabSessionState,
  tabId: number,
  pageKey: string | null
): string | null {
  const record = state.tabs[String(tabId)]
  if (!record) return null

  if (pageKey !== null) {
    record.lastPageKey = pageKey
    record.updatedAt = Date.now()
    if (record.pendingSessionId) {
      if (Object.prototype.hasOwnProperty.call(record.pageSessions, pageKey)) {
        delete record.pageSessions[pageKey]
      }
      record.pageSessions[pageKey] = record.pendingSessionId
      record.pendingSessionId = null
      prunePagesForRecord(record, pageKey)
    } else if (Object.prototype.hasOwnProperty.call(record.pageSessions, pageKey)) {
      const existing = record.pageSessions[pageKey]
      delete record.pageSessions[pageKey]
      record.pageSessions[pageKey] = existing
    }
    return record.pageSessions[pageKey] ?? null
  }

  if (record.pendingSessionId) {
    return record.pendingSessionId
  }

  if (record.lastPageKey) {
    return record.pageSessions[record.lastPageKey] ?? null
  }

  return null
}

export function removeTabFromState(state: WindowTabSessionState, tabId: number): void {
  delete state.tabs[String(tabId)]
}

export function replaceTabInState(
  state: WindowTabSessionState,
  addedTabId: number,
  removedTabId: number
): void {
  const removedKey = String(removedTabId)
  const addedKey = String(addedTabId)
  const existing = state.tabs[removedKey]
  if (!existing) return

  delete state.tabs[removedKey]
  if (!state.tabs[addedKey]) {
    state.tabs[addedKey] = {
      lastPageKey: existing.lastPageKey,
      pendingSessionId: existing.pendingSessionId ?? null,
      pageSessions: { ...existing.pageSessions },
      updatedAt: Date.now(),
    }
  } else {
    const target = state.tabs[addedKey]
    target.pageSessions = { ...existing.pageSessions, ...target.pageSessions }
    target.lastPageKey = target.lastPageKey ?? existing.lastPageKey
    target.pendingSessionId = target.pendingSessionId ?? existing.pendingSessionId ?? null
    target.updatedAt = Math.max(target.updatedAt, existing.updatedAt)
    prunePagesForRecord(target, target.lastPageKey)
  }

  pruneTabsInState(state, addedKey)
}

export function removeSessionFromState(state: WindowTabSessionState, sessionId: string): void {
  for (const [tabKey, record] of Object.entries(state.tabs)) {
    let changed = false
    if (record.pendingSessionId === sessionId) {
      record.pendingSessionId = null
      changed = true
    }

    for (const [pageKey, mappedSessionId] of Object.entries(record.pageSessions)) {
      if (mappedSessionId === sessionId) {
        delete record.pageSessions[pageKey]
        changed = true
      }
    }

    if (changed) {
      if (isRecordEmpty(record)) {
        delete state.tabs[tabKey]
      } else {
        record.updatedAt = Date.now()
      }
    }
  }
}

export function pruneStaleSessions(
  state: WindowTabSessionState,
  validSessionIds: Set<string>
): boolean {
  let changed = false

  for (const [tabKey, record] of Object.entries(state.tabs)) {
    if (record.pendingSessionId && !validSessionIds.has(record.pendingSessionId)) {
      record.pendingSessionId = null
      changed = true
    }

    for (const [pageKey, mappedSessionId] of Object.entries(record.pageSessions)) {
      if (!validSessionIds.has(mappedSessionId)) {
        delete record.pageSessions[pageKey]
        changed = true
      }
    }

    if (isRecordEmpty(record)) {
      delete state.tabs[tabKey]
      changed = true
    }
  }

  return changed
}

function sanitizeTabRecord(rawRecord: unknown): TabSessionRecord | null {
  if (!rawRecord || typeof rawRecord !== 'object') {
    return null
  }

  const candidate = rawRecord as Record<string, unknown>
  const lastPageKey = typeof candidate.lastPageKey === 'string' ? candidate.lastPageKey : null
  const pendingSessionId =
    typeof candidate.pendingSessionId === 'string' && candidate.pendingSessionId
      ? candidate.pendingSessionId
      : null
  const updatedAt =
    typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)
      ? candidate.updatedAt
      : Date.now()

  const pageSessions: Record<string, string> = {}
  if (candidate.pageSessions && typeof candidate.pageSessions === 'object') {
    for (const [pageKey, sessionId] of Object.entries(
      candidate.pageSessions as Record<string, unknown>
    )) {
      if (typeof pageKey === 'string' && pageKey && typeof sessionId === 'string' && sessionId) {
        pageSessions[pageKey] = sessionId
      }
    }
  }

  const record: TabSessionRecord = {
    lastPageKey,
    pendingSessionId,
    pageSessions,
    updatedAt,
  }
  prunePagesForRecord(record, lastPageKey)

  if (isRecordEmpty(record)) {
    return null
  }

  return record
}

export function deserializeWindowTabSessionState(raw: unknown): WindowTabSessionState {
  const result = createEmptyWindowTabSessionState()
  if (!raw || typeof raw !== 'object') {
    return result
  }

  const candidate = raw as Record<string, unknown>

  // v2 format
  if (candidate.version === 2 && candidate.tabs && typeof candidate.tabs === 'object') {
    for (const [tabKey, rawRecord] of Object.entries(candidate.tabs as Record<string, unknown>)) {
      const numericTabId = Number(tabKey)
      if (!Number.isInteger(numericTabId) || numericTabId < 0) continue
      const record = sanitizeTabRecord(rawRecord)
      if (record) {
        result.tabs[String(numericTabId)] = record
      }
    }
    pruneTabsInState(result)
    return result
  }

  // Legacy v1 format migration: { tabId: number | null, pageKey: string | null, sessionId: string | null }
  const legacyTabId = candidate.tabId
  const legacyPageKey = candidate.pageKey
  const legacySessionId = candidate.sessionId
  if (
    typeof legacyTabId === 'number' &&
    Number.isInteger(legacyTabId) &&
    typeof legacySessionId === 'string' &&
    legacySessionId
  ) {
    bindTabPageSession(
      result,
      legacyTabId,
      typeof legacyPageKey === 'string' ? legacyPageKey : null,
      legacySessionId
    )
  }

  return result
}

export function mergeWindowTabSessionState(
  hydrated: WindowTabSessionState,
  local: WindowTabSessionState
): WindowTabSessionState {
  const merged = cloneWindowTabSessionState(hydrated)

  for (const [tabKey, localRecord] of Object.entries(local.tabs)) {
    const existing = merged.tabs[tabKey]
    if (!existing) {
      merged.tabs[tabKey] = {
        lastPageKey: localRecord.lastPageKey,
        pendingSessionId: localRecord.pendingSessionId ?? null,
        pageSessions: { ...localRecord.pageSessions },
        updatedAt: localRecord.updatedAt,
      }
      continue
    }

    existing.pageSessions = {
      ...existing.pageSessions,
      ...localRecord.pageSessions,
    }
    existing.lastPageKey = localRecord.lastPageKey ?? existing.lastPageKey
    existing.pendingSessionId = localRecord.pendingSessionId ?? existing.pendingSessionId ?? null
    existing.updatedAt = Math.max(existing.updatedAt, localRecord.updatedAt)
    prunePagesForRecord(existing, existing.lastPageKey)
  }

  pruneTabsInState(merged)
  return merged
}

export function cloneWindowTabSessionState(state: WindowTabSessionState): WindowTabSessionState {
  const clonedTabs: Record<string, TabSessionRecord> = {}
  for (const [tabKey, record] of Object.entries(state.tabs)) {
    clonedTabs[tabKey] = {
      lastPageKey: record.lastPageKey,
      pendingSessionId: record.pendingSessionId ?? null,
      pageSessions: { ...record.pageSessions },
      updatedAt: record.updatedAt,
    }
  }
  return {
    version: 2,
    tabs: clonedTabs,
  }
}
