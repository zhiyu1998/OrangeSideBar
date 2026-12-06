/**
 * models.dev Catalog Sync, Storage & Prefix-Aware Matching
 *
 * Fetches https://models.dev/api.json with ETag conditional requests,
 * stores a compact context/output projection in chrome.storage.local
 * (isolated from settings store), and provides O(1) indexed lookup
 * supporting arbitrary relay/aggregator model ID prefixes.
 */

import type { ApiSpec } from '@/types/provider'

export const MODELS_DEV_API_URL = 'https://models.dev/api.json'
export const MODELS_DEV_CATALOG_STORAGE_KEY = 'orangesidebar_models_dev_catalog'
export const MODELS_DEV_CATALOG_TTL_MS = 24 * 60 * 60 * 1000

export type CompactModelLimit = [context: number, output: number]

export interface ModelsDevCatalog {
  version: 1
  source: 'models.dev'
  etag?: string
  fetchedAt: number
  providerCount: number
  modelCount: number
  byProvider: Record<string, Record<string, CompactModelLimit>>
  apiHostToProvider: Record<string, string>
}

export interface ModelsDevMatch {
  context?: number
  output?: number
  matchedProvider: string
  matchedModelId: string
}

export interface SyncModelsDevResult {
  catalog: ModelsDevCatalog
  status: 'updated' | 'not_modified'
}

interface IndexedEntry {
  originalId: string
  limit: CompactModelLimit
}

interface GlobalIndexedEntry {
  provider: string
  modelId: string
  limit: CompactModelLimit
}

interface CatalogIndex {
  catalogRef: ModelsDevCatalog
  byProviderExact: Map<string, Map<string, IndexedEntry>>
  byProviderNormalized: Map<string, Map<string, IndexedEntry>>
  byProviderLeaf: Map<string, Map<string, IndexedEntry>>
  byProviderLeafNormalized: Map<string, Map<string, IndexedEntry>>
  globalByExact: Map<string, GlobalIndexedEntry[]>
  globalByLeaf: Map<string, GlobalIndexedEntry[]>
  globalByNormalizedLeaf: Map<string, GlobalIndexedEntry[]>
}

const BUILTIN_TO_MODELS_DEV_PROVIDERS: Record<string, string[]> = {
  openai: ['openai'],
  anthropic: ['anthropic'],
  deepseek: ['deepseek'],
  zhipu: ['zhipuai', 'zhipuai-coding-plan'],
  moonshot: ['moonshotai', 'moonshotai-cn'],
  siliconflow: ['siliconflow', 'siliconflow-cn'],
  openrouter: ['openrouter'],
  groq: ['groq'],
  grok: ['xai'],
  mistral: ['mistral'],
  ollama: ['ollama-cloud'],
  google: ['google', 'google-vertex'],
}

const PREFIX_PROVIDER_ALIASES: Record<string, string[]> = {
  openai: ['openai'],
  anthropic: ['anthropic'],
  claude: ['anthropic'],
  deepseek: ['deepseek'],
  'deepseek-ai': ['deepseek'],
  google: ['google', 'google-vertex'],
  gemini: ['google', 'google-vertex'],
  xai: ['xai'],
  'x-ai': ['xai'],
  grok: ['xai'],
  qwen: ['alibaba', 'alibaba-cn'],
  alibaba: ['alibaba', 'alibaba-cn'],
  dashscope: ['alibaba', 'alibaba-cn'],
  zhipu: ['zhipuai', 'zhipuai-coding-plan'],
  zhipuai: ['zhipuai', 'zhipuai-coding-plan'],
  zai: ['zhipuai', 'zhipuai-coding-plan'],
  'z-ai': ['zhipuai', 'zhipuai-coding-plan'],
  moonshot: ['moonshotai', 'moonshotai-cn'],
  moonshotai: ['moonshotai', 'moonshotai-cn'],
  kimi: ['moonshotai', 'moonshotai-cn'],
  mistral: ['mistral'],
  mistralai: ['mistral'],
  'meta-llama': ['groq', 'openrouter'],
  minimax: ['minimax', 'minimax-cn'],
  cohere: ['cohere'],
  perplexity: ['perplexity'],
  siliconflow: ['siliconflow', 'siliconflow-cn'],
  openrouter: ['openrouter'],
  groq: ['groq'],
  ollama: ['ollama-cloud'],
}

const MAJOR_OFFICIAL_PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'xai',
  'alibaba',
  'alibaba-cn',
  'zhipuai',
  'moonshotai',
  'moonshotai-cn',
  'mistral',
  'minimax',
  'minimax-cn',
  'cohere',
  'perplexity',
]

const MAJOR_AGGREGATOR_PROVIDERS = [
  'openrouter',
  'siliconflow',
  'siliconflow-cn',
  'groq',
  'togetherai',
  'fireworks-ai',
  'deepinfra',
  'novita-ai',
  'ollama-cloud',
]

const PROVIDER_PRIORITY_MAP = new Map<string, number>([
  ...MAJOR_OFFICIAL_PROVIDERS.map((p, idx) => [p, idx] as const),
  ...MAJOR_AGGREGATOR_PROVIDERS.map((p, idx) => [p, 100 + idx] as const),
])

let memoryCatalog: ModelsDevCatalog | null = null
let memoryIndex: CatalogIndex | null = null
let inFlightSync: Promise<SyncModelsDevResult> | null = null
let storageListenerRegistered = false
const catalogSubscribers = new Set<(catalog: ModelsDevCatalog | null) => void>()

function hasChromeStorage(): boolean {
  return typeof chrome !== 'undefined' && !!chrome.storage?.local
}

function notifySubscribers(catalog: ModelsDevCatalog | null): void {
  for (const listener of catalogSubscribers) {
    try {
      listener(catalog)
    } catch {
      // Ignore subscriber errors
    }
  }
}

function ensureStorageListener(): void {
  if (storageListenerRegistered || typeof chrome === 'undefined' || !chrome.storage?.onChanged) {
    return
  }
  storageListenerRegistered = true
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return
    const change = changes[MODELS_DEV_CATALOG_STORAGE_KEY]
    if (!change) return
    const next = isValidCatalog(change.newValue) ? change.newValue : null
    memoryCatalog = next
    memoryIndex = null
    notifySubscribers(next)
  })
}

function isValidCatalog(value: unknown): value is ModelsDevCatalog {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<ModelsDevCatalog>
  return (
    candidate.version === 1 &&
    candidate.source === 'models.dev' &&
    typeof candidate.fetchedAt === 'number' &&
    !!candidate.byProvider &&
    typeof candidate.byProvider === 'object'
  )
}

/**
 * Subscribe to catalog changes (including cross-context updates via chrome.storage.onChanged).
 */
export function subscribeModelsDevCatalog(
  listener: (catalog: ModelsDevCatalog | null) => void
): () => void {
  ensureStorageListener()
  catalogSubscribers.add(listener)
  return () => {
    catalogSubscribers.delete(listener)
  }
}

/**
 * Build a compact projection (~380 KB) from the full models.dev /api.json payload.
 */
export function buildCompactCatalog(
  rawPayload: unknown,
  etag?: string,
  fetchedAt = Date.now()
): ModelsDevCatalog {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    throw new Error('Invalid models.dev payload')
  }

  const byProvider: Record<string, Record<string, CompactModelLimit>> = {}
  const apiHostToProvider: Record<string, string> = {}
  let providerCount = 0
  let modelCount = 0

  for (const [providerId, rawProvider] of Object.entries(rawPayload as Record<string, unknown>)) {
    if (!rawProvider || typeof rawProvider !== 'object' || Array.isArray(rawProvider)) continue
    const providerObj = rawProvider as Record<string, unknown>

    if (typeof providerObj.api === 'string' && providerObj.api.trim()) {
      try {
        const hostname = new URL(providerObj.api.trim()).hostname.toLowerCase()
        if (hostname && !apiHostToProvider[hostname]) {
          apiHostToProvider[hostname] = providerId
        }
      } catch {
        // Ignore malformed API URLs
      }
    }

    const rawModels = providerObj.models
    if (!rawModels || typeof rawModels !== 'object' || Array.isArray(rawModels)) continue

    const compactModels: Record<string, CompactModelLimit> = {}
    let providerModelCount = 0

    for (const [modelId, rawModel] of Object.entries(rawModels as Record<string, unknown>)) {
      if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) continue
      const limitObj = (rawModel as Record<string, unknown>).limit
      if (!limitObj || typeof limitObj !== 'object') continue

      const limitRecord = limitObj as Record<string, unknown>
      const ctxRaw = Number(limitRecord.context)
      const outRaw = Number(limitRecord.output)
      const ctx = Number.isFinite(ctxRaw) && ctxRaw > 0 ? Math.floor(ctxRaw) : 0
      const out = Number.isFinite(outRaw) && outRaw > 0 ? Math.floor(outRaw) : 0

      if (ctx > 0 || out > 0) {
        compactModels[modelId] = [ctx, out]
        providerModelCount += 1
        modelCount += 1
      }
    }

    if (providerModelCount > 0) {
      byProvider[providerId] = compactModels
      providerCount += 1
    }
  }

  return {
    version: 1,
    source: 'models.dev',
    ...(etag ? { etag } : {}),
    fetchedAt,
    providerCount,
    modelCount,
    byProvider,
    apiHostToProvider,
  }
}

async function persistCatalog(catalog: ModelsDevCatalog): Promise<void> {
  memoryCatalog = catalog
  memoryIndex = null
  notifySubscribers(catalog)

  if (!hasChromeStorage()) return

  await new Promise<void>((resolve) => {
    try {
      chrome.storage.local.set({ [MODELS_DEV_CATALOG_STORAGE_KEY]: catalog }, () => {
        resolve()
      })
    } catch {
      resolve()
    }
  })
}

/**
 * Load the cached compact catalog from memory or chrome.storage.local.
 */
export async function loadModelsDevCatalog(): Promise<ModelsDevCatalog | null> {
  ensureStorageListener()
  if (memoryCatalog) {
    return memoryCatalog
  }
  if (!hasChromeStorage()) {
    return null
  }

  const loaded = await new Promise<ModelsDevCatalog | null>((resolve) => {
    try {
      chrome.storage.local.get(MODELS_DEV_CATALOG_STORAGE_KEY, (result) => {
        const raw = result?.[MODELS_DEV_CATALOG_STORAGE_KEY]
        resolve(isValidCatalog(raw) ? raw : null)
      })
    } catch {
      resolve(null)
    }
  })

  if (loaded) {
    memoryCatalog = loaded
    memoryIndex = null
  }
  return loaded
}

export function isCatalogStale(catalog: ModelsDevCatalog | null, now = Date.now()): boolean {
  if (!catalog) return true
  return now - catalog.fetchedAt > MODELS_DEV_CATALOG_TTL_MS
}

function createFetchSignal(
  externalSignal?: AbortSignal,
  timeoutMs = 15000
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort()

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort()
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  const timer = globalThis.setTimeout(() => {
    controller.abort()
  }, timeoutMs)

  return {
    signal: controller.signal,
    cleanup: () => {
      globalThis.clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    },
  }
}

/**
 * Fetch and update the compact catalog from https://models.dev/api.json.
 * Uses If-None-Match ETag conditional caching and deduplicates concurrent requests.
 */
export async function syncModelsDevCatalog(options?: {
  force?: boolean
  signal?: AbortSignal
  timeoutMs?: number
}): Promise<SyncModelsDevResult> {
  if (inFlightSync) {
    return inFlightSync
  }

  const task = (async (): Promise<SyncModelsDevResult> => {
    const cached = await loadModelsDevCatalog()
    const headers: Record<string, string> = {}

    if (cached?.etag) {
      headers['If-None-Match'] = cached.etag
    }

    const { signal, cleanup } = createFetchSignal(options?.signal, options?.timeoutMs ?? 20000)

    try {
      const response = await fetch(MODELS_DEV_API_URL, {
        method: 'GET',
        cache: 'no-store',
        headers,
        signal,
      })

      if (response.status === 304 && cached) {
        const refreshed: ModelsDevCatalog = {
          ...cached,
          fetchedAt: Date.now(),
        }
        await persistCatalog(refreshed)
        return { catalog: refreshed, status: 'not_modified' }
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
      }

      const payload: unknown = await response.json()
      const etag = response.headers.get('etag') || undefined
      const nextCatalog = buildCompactCatalog(payload, etag, Date.now())
      await persistCatalog(nextCatalog)
      return { catalog: nextCatalog, status: 'updated' }
    } finally {
      cleanup()
    }
  })()

  inFlightSync = task
  try {
    return await task
  } finally {
    if (inFlightSync === task) {
      inFlightSync = null
    }
  }
}

/**
 * Ensure a catalog is available.
 * - If missing and waitIfMissing is true, awaits an initial sync (returns null on error).
 * - If present and stale, returns cached data immediately and refreshes in background.
 */
export async function ensureModelsDevCatalog(options?: {
  waitIfMissing?: boolean
  timeoutMs?: number
}): Promise<ModelsDevCatalog | null> {
  const cached = await loadModelsDevCatalog()
  if (!cached) {
    if (options?.waitIfMissing === false) {
      return null
    }
    try {
      const result = await syncModelsDevCatalog({ timeoutMs: options?.timeoutMs ?? 8000 })
      return result.catalog
    } catch {
      return null
    }
  }

  if (isCatalogStale(cached)) {
    void syncModelsDevCatalog({ timeoutMs: options?.timeoutMs ?? 15000 }).catch(() => {
      // Keep stale cache silently if offline or rate-limited
    })
  }

  return cached
}

/**
 * Normalize separator conventions:
 * - Replace dots between digits with hyphens (e.g., 4.5 -> 4-5)
 * - Replace underscores with hyphens
 */
function normalizeSeparators(idLower: string): string {
  return idLower
    .replace(/(?<=\d)\.(?=\d)/g, '-')
    .replace(/_/g, '-')
}

function stripTagsAndVersionSuffix(idLower: string): string {
  return idLower.replace(/(?::[^/]+|@[^/]+)$/, '')
}

function stripTrailingDateOrChannel(idLower: string): string {
  const stripped = idLower.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2}|latest|preview|exp)$/, '')
  return stripped.length >= 3 ? stripped : idLower
}

function extractLeaf(idLower: string): string {
  const idx = idLower.lastIndexOf('/')
  return idx >= 0 ? idLower.slice(idx + 1) : idLower
}

function getCatalogIndex(catalog: ModelsDevCatalog): CatalogIndex {
  if (memoryIndex && memoryIndex.catalogRef === catalog) {
    return memoryIndex
  }

  const byProviderExact = new Map<string, Map<string, IndexedEntry>>()
  const byProviderNormalized = new Map<string, Map<string, IndexedEntry>>()
  const byProviderLeaf = new Map<string, Map<string, IndexedEntry>>()
  const byProviderLeafNormalized = new Map<string, Map<string, IndexedEntry>>()
  const globalByExact = new Map<string, GlobalIndexedEntry[]>()
  const globalByLeaf = new Map<string, GlobalIndexedEntry[]>()
  const globalByNormalizedLeaf = new Map<string, GlobalIndexedEntry[]>()

  const pushGlobal = (map: Map<string, GlobalIndexedEntry[]>, key: string, entry: GlobalIndexedEntry) => {
    let list = map.get(key)
    if (!list) {
      list = []
      map.set(key, list)
    }
    list.push(entry)
  }

  for (const [provider, models] of Object.entries(catalog.byProvider)) {
    const exactMap = new Map<string, IndexedEntry>()
    const normMap = new Map<string, IndexedEntry>()
    const leafMap = new Map<string, IndexedEntry>()
    const leafNormMap = new Map<string, IndexedEntry>()

    for (const [modelId, limit] of Object.entries(models)) {
      const lower = modelId.toLowerCase()
      const norm = normalizeSeparators(stripTagsAndVersionSuffix(lower))
      const leaf = extractLeaf(lower)
      const leafNorm = normalizeSeparators(stripTagsAndVersionSuffix(leaf))
      const entry: IndexedEntry = { originalId: modelId, limit }
      const globalEntry: GlobalIndexedEntry = { provider, modelId, limit }

      if (!exactMap.has(lower)) exactMap.set(lower, entry)
      if (!normMap.has(norm)) normMap.set(norm, entry)
      if (!leafMap.has(leaf)) leafMap.set(leaf, entry)
      if (!leafNormMap.has(leafNorm)) leafNormMap.set(leafNorm, entry)

      pushGlobal(globalByExact, lower, globalEntry)
      pushGlobal(globalByLeaf, leaf, globalEntry)
      pushGlobal(globalByNormalizedLeaf, leafNorm, globalEntry)
    }

    byProviderExact.set(provider, exactMap)
    byProviderNormalized.set(provider, normMap)
    byProviderLeaf.set(provider, leafMap)
    byProviderLeafNormalized.set(provider, leafNormMap)
  }

  memoryIndex = {
    catalogRef: catalog,
    byProviderExact,
    byProviderNormalized,
    byProviderLeaf,
    byProviderLeafNormalized,
    globalByExact,
    globalByLeaf,
    globalByNormalizedLeaf,
  }
  return memoryIndex
}

function inferProvidersFromModelLeaf(leafLower: string): string[] {
  if (leafLower.startsWith('deepseek')) return ['deepseek']
  if (leafLower.startsWith('claude')) return ['anthropic']
  if (
    leafLower.startsWith('gpt-') ||
    leafLower.startsWith('o1') ||
    leafLower.startsWith('o3') ||
    leafLower.startsWith('o4') ||
    leafLower.startsWith('chatgpt-')
  ) {
    return ['openai']
  }
  if (leafLower.startsWith('gemini') || leafLower.startsWith('gemma')) {
    return ['google', 'google-vertex']
  }
  if (leafLower.startsWith('glm')) return ['zhipuai', 'zhipuai-coding-plan']
  if (leafLower.startsWith('qwen') || leafLower.startsWith('qwq') || leafLower.startsWith('qvq')) {
    return ['alibaba', 'alibaba-cn']
  }
  if (leafLower.startsWith('kimi') || leafLower.startsWith('moonshot')) {
    return ['moonshotai', 'moonshotai-cn']
  }
  if (leafLower.startsWith('grok')) return ['xai']
  if (
    leafLower.startsWith('mistral') ||
    leafLower.startsWith('codestral') ||
    leafLower.startsWith('pixtral') ||
    leafLower.startsWith('ministral') ||
    leafLower.startsWith('magistral') ||
    leafLower.startsWith('devstral')
  ) {
    return ['mistral']
  }
  if (leafLower.startsWith('minimax')) return ['minimax', 'minimax-cn']
  if (leafLower.startsWith('command-')) return ['cohere']
  if (leafLower.startsWith('sonar')) return ['perplexity']
  return []
}

function buildQueryVariants(rawModelId: string): {
  variants: string[]
  leafLower: string
  segmentProviderHints: string[]
} {
  const trimmed = rawModelId.trim().replace(/^models\//i, '')
  const segments = trimmed.split('/').map((s) => s.trim()).filter(Boolean)

  const segmentProviderHints: string[] = []
  if (segments.length >= 2) {
    const candidates = [segments[0].toLowerCase()]
    if (segments.length >= 3) {
      candidates.push(segments[segments.length - 2].toLowerCase())
    }
    for (const seg of candidates) {
      const aliased = PREFIX_PROVIDER_ALIASES[seg]
      if (aliased) {
        segmentProviderHints.push(...aliased)
      } else {
        segmentProviderHints.push(seg)
      }
    }
  }

  const rawCandidates: string[] = []
  if (trimmed) rawCandidates.push(trimmed)
  if (segments.length >= 2) {
    const withoutFirst = segments.slice(1).join('/')
    if (withoutFirst) rawCandidates.push(withoutFirst)
    const leaf = segments[segments.length - 1]
    if (leaf) rawCandidates.push(leaf)
  }

  const variants: string[] = []
  const seen = new Set<string>()
  const pushVariant = (value: string) => {
    if (value && !seen.has(value)) {
      seen.add(value)
      variants.push(value)
    }
  }

  // Order across all candidates by match strictness:
  // 1) exact lower, 2) tag-stripped, 3) separator-normalized, 4) date/channel-stripped
  for (const cand of rawCandidates) {
    pushVariant(cand.toLowerCase())
  }
  for (const cand of rawCandidates) {
    pushVariant(stripTagsAndVersionSuffix(cand.toLowerCase()))
  }
  for (const cand of rawCandidates) {
    pushVariant(normalizeSeparators(stripTagsAndVersionSuffix(cand.toLowerCase())))
  }
  for (const cand of rawCandidates) {
    const norm = normalizeSeparators(stripTagsAndVersionSuffix(cand.toLowerCase()))
    pushVariant(stripTrailingDateOrChannel(norm))
  }

  const leafLower = (segments[segments.length - 1] || trimmed).toLowerCase()
  return { variants, leafLower, segmentProviderHints }
}

function lookupInProvider(
  index: CatalogIndex,
  provider: string,
  variants: string[]
): ModelsDevMatch | null {
  const exactMap = index.byProviderExact.get(provider)
  if (!exactMap) return null

  const normMap = index.byProviderNormalized.get(provider)
  const leafMap = index.byProviderLeaf.get(provider)
  const leafNormMap = index.byProviderLeafNormalized.get(provider)

  const matchFromEntry = (entry: IndexedEntry | undefined): ModelsDevMatch | null => {
    if (!entry) return null
    const [ctx, out] = entry.limit
    return {
      ...(ctx > 0 ? { context: ctx } : {}),
      ...(out > 0 ? { output: out } : {}),
      matchedProvider: provider,
      matchedModelId: entry.originalId,
    }
  }

  for (const v of variants) {
    const exactHit = matchFromEntry(exactMap.get(v))
    if (exactHit) return exactHit
  }
  if (normMap) {
    for (const v of variants) {
      const normHit = matchFromEntry(normMap.get(v))
      if (normHit) return normHit
    }
  }
  if (leafMap) {
    for (const v of variants) {
      if (v.includes('/')) continue
      const leafHit = matchFromEntry(leafMap.get(v))
      if (leafHit) return leafHit
    }
  }
  if (leafNormMap) {
    for (const v of variants) {
      if (v.includes('/')) continue
      const leafNormHit = matchFromEntry(leafNormMap.get(v))
      if (leafNormHit) return leafNormHit
    }
  }

  return null
}

function pickBestGlobalCandidate(candidates: GlobalIndexedEntry[]): GlobalIndexedEntry | null {
  if (candidates.length === 0) return null
  const sorted = candidates.slice().sort((a, b) => {
    const aBoth = a.limit[0] > 0 && a.limit[1] > 0 ? 0 : 1
    const bBoth = b.limit[0] > 0 && b.limit[1] > 0 ? 0 : 1
    if (aBoth !== bBoth) return aBoth - bBoth

    const aPri = PROVIDER_PRIORITY_MAP.get(a.provider) ?? 999
    const bPri = PROVIDER_PRIORITY_MAP.get(b.provider) ?? 999
    if (aPri !== bPri) return aPri - bPri

    const aOut = a.limit[1] > 0 ? a.limit[1] : Number.MAX_SAFE_INTEGER
    const bOut = b.limit[1] > 0 ? b.limit[1] : Number.MAX_SAFE_INTEGER
    if (aOut !== bOut) return aOut - bOut

    return b.limit[0] - a.limit[0]
  })
  return sorted[0]
}

/**
 * Resolve model limits from the compact models.dev catalog with prefix-aware matching.
 */
export function findModelInCatalog(
  catalog: ModelsDevCatalog,
  query: {
    modelId: string
    providerId?: string | null
    baseUrl?: string
    apiSpec?: ApiSpec
  }
): ModelsDevMatch | null {
  const rawModelId = (query.modelId || '').trim()
  if (!rawModelId) return null

  const index = getCatalogIndex(catalog)
  const { variants, leafLower, segmentProviderHints } = buildQueryVariants(rawModelId)

  const tier1: string[] = []
  const tier2: string[] = []
  const tier3: string[] = []
  const seenProviders = new Set<string>()

  const pushUnique = (list: string[], provider: string | undefined) => {
    if (!provider || seenProviders.has(provider) || !catalog.byProvider[provider]) return
    seenProviders.add(provider)
    list.push(provider)
  }

  // Tier 1: explicit providerId, baseUrl host match, and model prefix segments
  if (query.providerId) {
    const mapped = BUILTIN_TO_MODELS_DEV_PROVIDERS[query.providerId]
    if (mapped) {
      for (const p of mapped) pushUnique(tier1, p)
    } else {
      pushUnique(tier1, query.providerId)
    }
  }

  if (query.baseUrl) {
    try {
      const host = new URL(query.baseUrl.trim()).hostname.toLowerCase()
      pushUnique(tier1, catalog.apiHostToProvider[host])
    } catch {
      // Ignore invalid baseUrl
    }
  }

  for (const hint of segmentProviderHints) {
    pushUnique(tier1, hint)
  }

  // Tier 2: inferred official providers by model family + apiSpec hint + major official providers
  const cleanLeaf = stripTagsAndVersionSuffix(leafLower)
  for (const inferred of inferProvidersFromModelLeaf(cleanLeaf)) {
    pushUnique(tier2, inferred)
  }
  if (query.apiSpec === 'anthropic') {
    pushUnique(tier2, 'anthropic')
  } else if (query.apiSpec === 'google') {
    pushUnique(tier2, 'google')
    pushUnique(tier2, 'google-vertex')
  } else if (query.apiSpec === 'openai') {
    pushUnique(tier2, 'openai')
  }
  for (const official of MAJOR_OFFICIAL_PROVIDERS) {
    pushUnique(tier2, official)
  }

  // Tier 3: major aggregators
  for (const agg of MAJOR_AGGREGATOR_PROVIDERS) {
    pushUnique(tier3, agg)
  }

  for (const tier of [tier1, tier2, tier3]) {
    for (const provider of tier) {
      const hit = lookupInProvider(index, provider, variants)
      if (hit) return hit
    }
  }

  // Tier 4: global fallback across all remaining providers
  for (const map of [index.globalByExact, index.globalByLeaf, index.globalByNormalizedLeaf]) {
    for (const v of variants) {
      const list = map.get(v)
      if (!list || list.length === 0) continue
      const best = pickBestGlobalCandidate(list)
      if (best) {
        const [ctx, out] = best.limit
        return {
          ...(ctx > 0 ? { context: ctx } : {}),
          ...(out > 0 ? { output: out } : {}),
          matchedProvider: best.provider,
          matchedModelId: best.modelId,
        }
      }
    }
  }

  return null
}
