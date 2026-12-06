import type { McpServerDraft, McpTransport } from '@/types/mcp'

export const DEFAULT_MCP_TOOL_TIMEOUT_SEC = 60
export const DEFAULT_MCP_CONNECT_TIMEOUT_SEC = 15
export const MCP_SERVER_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/

export function isValidMcpServerName(name: string): boolean {
  return MCP_SERVER_NAME_PATTERN.test(name.trim())
}

export function isValidMcpUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function normalizeHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return undefined
  const normalized: Record<string, string> = {}
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.trim()
    if (!key) continue
    normalized[key] = typeof rawValue === 'string' ? rawValue : String(rawValue ?? '')
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

export function serializeMcpServerToJson(draft: McpServerDraft): string {
  const serverName = draft.name.trim()
  const headers = normalizeHeaders(draft.headers)
  const entry: Record<string, unknown> = {
    type: draft.transport,
    url: draft.url.trim(),
  }

  if (headers) {
    entry.headers = headers
  }

  if (
    typeof draft.toolTimeoutSec === 'number' &&
    Number.isFinite(draft.toolTimeoutSec) &&
    draft.toolTimeoutSec > 0 &&
    draft.toolTimeoutSec !== DEFAULT_MCP_TOOL_TIMEOUT_SEC
  ) {
    entry.timeout = draft.toolTimeoutSec
  }

  return JSON.stringify(
    {
      mcpServers: {
        [serverName]: entry,
      },
    },
    null,
    2
  )
}

export type ParseMcpConfigResult =
  | { ok: true; servers: McpServerDraft[] }
  | {
      ok: false
      errorCode: 'invalid_json' | 'empty' | 'stdio_unsupported' | 'invalid_url' | 'invalid_name'
      detail?: string
    }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeTransport(rawType: unknown, url: string): McpTransport | 'stdio' | null {
  if (typeof rawType === 'string' && rawType.trim()) {
    const lower = rawType.trim().toLowerCase()
    if (lower === 'sse') return 'sse'
    if (
      lower === 'http' ||
      lower === 'streamablehttp' ||
      lower === 'streamable-http' ||
      lower === 'streamable_http'
    ) {
      return 'http'
    }
    if (lower === 'stdio' || lower === 'command') {
      return 'stdio'
    }
    return null
  }

  try {
    const parsed = new URL(url)
    if (/\/sse\/?$/i.test(parsed.pathname)) {
      return 'sse'
    }
  } catch {
    // Ignore URL parse error here; validated separately
  }
  return 'http'
}

function parseEntryHeaders(rawHeaders: unknown): Record<string, string> | undefined {
  if (!isPlainObject(rawHeaders)) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawHeaders)) {
    const trimmedKey = key.trim()
    if (!trimmedKey) continue
    if (value === undefined || value === null) continue
    out[trimmedKey] = typeof value === 'string' ? value : String(value)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function parseTimeoutSec(entry: Record<string, unknown>): number | undefined {
  const candidate = entry.toolTimeoutSec ?? entry.timeout
  if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
    return Math.round(candidate)
  }
  if (typeof candidate === 'string' && candidate.trim()) {
    const parsed = Number(candidate.trim())
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed)
    }
  }
  return undefined
}

export function parseMcpConfigJson(raw: string): ParseMcpConfigResult {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, errorCode: 'empty' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    return {
      ok: false,
      errorCode: 'invalid_json',
      detail: err instanceof Error ? err.message : String(err),
    }
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, errorCode: 'invalid_json' }
  }

  let entriesMap: Record<string, unknown>

  if (isPlainObject(parsed.mcpServers)) {
    entriesMap = parsed.mcpServers
  } else if (isPlainObject(parsed.servers)) {
    entriesMap = parsed.servers
  } else if (typeof parsed.url === 'string' || typeof parsed.command === 'string') {
    const fallbackName =
      typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : 'mcp-server'
    entriesMap = { [fallbackName]: parsed }
  } else {
    entriesMap = parsed
  }

  const keys = Object.keys(entriesMap)
  if (keys.length === 0) {
    return { ok: false, errorCode: 'empty' }
  }

  const servers: McpServerDraft[] = []

  for (const [rawName, rawConfig] of Object.entries(entriesMap)) {
    const name = rawName.trim()
    if (!name || !isValidMcpServerName(name)) {
      return { ok: false, errorCode: 'invalid_name', detail: rawName }
    }

    if (!isPlainObject(rawConfig)) {
      return { ok: false, errorCode: 'invalid_json', detail: name }
    }

    const rawUrl = typeof rawConfig.url === 'string' ? rawConfig.url.trim() : ''
    const hasCommand = typeof rawConfig.command === 'string' && rawConfig.command.trim().length > 0
    const rawType = rawConfig.type ?? rawConfig.transport

    if ((hasCommand && !rawUrl) || (typeof rawType === 'string' && rawType.trim().toLowerCase() === 'stdio')) {
      return { ok: false, errorCode: 'stdio_unsupported', detail: name }
    }

    if (!isValidMcpUrl(rawUrl)) {
      return { ok: false, errorCode: 'invalid_url', detail: rawUrl || name }
    }

    const transport = normalizeTransport(rawType, rawUrl)
    if (transport === 'stdio' || transport === null) {
      return { ok: false, errorCode: 'stdio_unsupported', detail: name }
    }

    servers.push({
      name,
      description:
        typeof rawConfig.description === 'string' && rawConfig.description.trim()
          ? rawConfig.description.trim()
          : undefined,
      transport,
      url: rawUrl,
      headers: parseEntryHeaders(rawConfig.headers),
      toolTimeoutSec: parseTimeoutSec(rawConfig),
    })
  }

  return { ok: true, servers }
}
