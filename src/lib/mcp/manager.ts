import type { ToolDefinition } from '@/lib/llm/types'
import type { McpServerConfig, McpTestResult, McpToolInfo } from '@/types/mcp'
import { DEFAULT_MCP_TOOL_TIMEOUT_SEC } from './config'
import { formatMcpToolCallResult, McpClient } from './client'

export interface RegisteredMcpToolMeta {
  llmName: string
  server: McpServerConfig
  toolName: string
}

export interface McpToolExecutionResult {
  ok: boolean
  text: string
  summary: string
}

export interface McpToolSession {
  readonly tools: ToolDefinition[]
  isMcpTool(llmName: string): boolean
  getToolMeta(llmName: string): RegisteredMcpToolMeta | undefined
  executeTool(
    llmName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<McpToolExecutionResult>
  dispose(): Promise<void>
}

function sanitizeIdentifierPart(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
  return cleaned || fallback
}

function shortDeterministicHash(input: string): string {
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36).padStart(6, '0').slice(0, 6)
}

/**
 * Build a provider-safe function name (`^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$`, max 64 chars)
 * compatible with OpenAI, Anthropic, and Gemini tool declarations.
 */
export function buildMcpLlmToolName(
  serverName: string,
  toolName: string,
  usedNames: Set<string>
): string {
  const safeServer = sanitizeIdentifierPart(serverName, 'srv')
  const safeTool = sanitizeIdentifierPart(toolName, 'tool')
  const rawBase = `mcp__${safeServer}__${safeTool}`
  const hash = shortDeterministicHash(`${serverName}\0${toolName}`)

  const fitMax64 = (base: string, suffix = ''): string => {
    const maxPrefixLen = 64 - suffix.length
    const trimmedPrefix = base.slice(0, Math.max(1, maxPrefixLen)).replace(/_+$/g, '')
    return `${trimmedPrefix}${suffix}`
  }

  let candidate =
    rawBase.length <= 64 ? rawBase : fitMax64(rawBase, `_${hash}`)

  if (!usedNames.has(candidate)) {
    usedNames.add(candidate)
    return candidate
  }

  for (let attempt = 1; attempt <= 99; attempt += 1) {
    const suffix = attempt === 1 ? `_${hash}` : `_${hash}_${attempt}`
    const next = fitMax64(rawBase, suffix)
    if (!usedNames.has(next)) {
      usedNames.add(next)
      return next
    }
  }

  const fallback = `mcp_${hash}_${usedNames.size}`
  usedNames.add(fallback)
  return fallback
}

export function normalizeMcpInputSchema(inputSchema?: Record<string, unknown>): Record<string, unknown> {
  if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) {
    return {
      type: 'object',
      properties: {},
    }
  }

  const normalized: Record<string, unknown> = { ...inputSchema }
  if (normalized.type !== 'object') {
    normalized.type = 'object'
  }
  if (
    !normalized.properties ||
    typeof normalized.properties !== 'object' ||
    Array.isArray(normalized.properties)
  ) {
    normalized.properties = {}
  }

  return normalized
}

export async function testMcpServer(
  server: McpServerConfig,
  signal?: AbortSignal
): Promise<McpTestResult> {
  const client = new McpClient(server)
  try {
    const initInfo = await client.connect(signal)
    const tools = await client.listTools(signal)
    return {
      ok: true,
      serverName: initInfo.serverInfo?.name,
      serverVersion: initInfo.serverInfo?.version,
      protocolVersion: initInfo.protocolVersion,
      tools,
      testedAt: Date.now(),
    }
  } catch (err) {
    return {
      ok: false,
      tools: [],
      error: err instanceof Error ? err.message : String(err),
      testedAt: Date.now(),
    }
  } finally {
    await client.close().catch(() => {})
  }
}

export async function createMcpToolSession(
  servers: McpServerConfig[],
  cachedToolsMap: Record<string, McpToolInfo[]>,
  onToolsDiscovered?: (serverId: string, tools: McpToolInfo[]) => void,
  signal?: AbortSignal
): Promise<McpToolSession> {
  const enabledServers = servers.filter((s) => s.enabled)
  const clients = new Map<string, McpClient>()
  const connectPromises = new Map<string, Promise<McpClient>>()
  const serverTools = new Map<string, McpToolInfo[]>()

  const serversToDiscover: McpServerConfig[] = []

  for (const server of enabledServers) {
    const cached = cachedToolsMap[server.id]
    if (Array.isArray(cached)) {
      serverTools.set(server.id, cached)
    } else {
      serversToDiscover.push(server)
    }
  }

  if (serversToDiscover.length > 0) {
    await Promise.allSettled(
      serversToDiscover.map(async (server) => {
        const client = new McpClient(server)
        try {
          await client.connect(signal)
          const discovered = await client.listTools(signal)
          clients.set(server.id, client)
          serverTools.set(server.id, discovered)
          onToolsDiscovered?.(server.id, discovered)
        } catch (err) {
          console.warn(`[MCP] Failed to discover tools for "${server.name}":`, err)
          await client.close().catch(() => {})
        }
      })
    )
  }

  const usedNames = new Set<string>()
  const definitions: ToolDefinition[] = []
  const metaMap = new Map<string, RegisteredMcpToolMeta>()

  for (const server of enabledServers) {
    const toolsList = serverTools.get(server.id)
    if (!toolsList || toolsList.length === 0) continue

    const disabledSet = new Set(server.disabledTools || [])

    for (const tool of toolsList) {
      if (disabledSet.has(tool.name)) continue

      const llmName = buildMcpLlmToolName(server.name, tool.name, usedNames)
      const descParts = [
        `[MCP: ${server.name}]`,
        tool.description?.trim() || tool.name,
      ]

      definitions.push({
        name: llmName,
        description: descParts.join(' '),
        parameters: normalizeMcpInputSchema(tool.inputSchema),
      })

      metaMap.set(llmName, {
        llmName,
        server,
        toolName: tool.name,
      })
    }
  }

  const getOrConnectClient = async (server: McpServerConfig, callSignal?: AbortSignal): Promise<McpClient> => {
    const existing = clients.get(server.id)
    if (existing) return existing

    const inflight = connectPromises.get(server.id)
    if (inflight) return inflight

    const promise = (async () => {
      const client = new McpClient(server)
      await client.connect(callSignal)
      clients.set(server.id, client)
      return client
    })()

    connectPromises.set(server.id, promise)
    try {
      return await promise
    } finally {
      connectPromises.delete(server.id)
    }
  }

  return {
    tools: definitions,
    isMcpTool(llmName: string): boolean {
      return metaMap.has(llmName)
    },
    getToolMeta(llmName: string): RegisteredMcpToolMeta | undefined {
      return metaMap.get(llmName)
    },
    async executeTool(
      llmName: string,
      args: Record<string, unknown>,
      callSignal?: AbortSignal
    ): Promise<McpToolExecutionResult> {
      const meta = metaMap.get(llmName)
      if (!meta) {
        return {
          ok: false,
          text: `Error: Unknown MCP tool "${llmName}".`,
          summary: `Unknown MCP tool: ${llmName}`,
        }
      }

      try {
        const client = await getOrConnectClient(meta.server, callSignal)
        const timeoutMs = (meta.server.toolTimeoutSec || DEFAULT_MCP_TOOL_TIMEOUT_SEC) * 1000
        const rawResult = await client.callTool(meta.toolName, args, timeoutMs, callSignal)
        return formatMcpToolCallResult(rawResult)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          text: `Error executing MCP tool ${meta.server.name}/${meta.toolName}: ${message}`,
          summary: message,
        }
      }
    },
    async dispose(): Promise<void> {
      const closing = Array.from(clients.values()).map((client) => client.close().catch(() => {}))
      clients.clear()
      connectPromises.clear()
      await Promise.allSettled(closing)
    },
  }
}
