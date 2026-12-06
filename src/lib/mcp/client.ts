import pkg from '../../../package.json'
import type { McpServerConfig, McpToolInfo } from '@/types/mcp'
import {
  DEFAULT_MCP_CONNECT_TIMEOUT_SEC,
  DEFAULT_MCP_TOOL_TIMEOUT_SEC,
  normalizeHeaders,
} from './config'
import { consumeSseStream } from './sse'

const MCP_PROTOCOL_VERSION = '2025-03-26'
const MAX_TOOL_OUTPUT_CHARS = 24000
const MAX_TOOL_PAGES = 20

// Separate rule ID range from src/background/index.ts (2000+)
let nextMcpDnrRuleId = 50000

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: number | string
  method: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc?: string
  id?: number | string | null
  result?: unknown
  error?: {
    code?: number
    message?: string
    data?: unknown
  }
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}

export interface McpInitializeResult {
  protocolVersion?: string
  serverInfo?: {
    name?: string
    version?: string
  }
}

class HttpStatusError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpStatusError'
    this.status = status
  }
}

function combineSignals(signals: Array<AbortSignal | undefined>): {
  signal: AbortSignal
  cleanup: () => void
} {
  const controller = new AbortController()
  const cleanups: Array<() => void> = []

  for (const sig of signals) {
    if (!sig) continue
    if (sig.aborted) {
      controller.abort(sig.reason)
      break
    }
    const onAbort = () => controller.abort(sig.reason)
    sig.addEventListener('abort', onAbort, { once: true })
    cleanups.push(() => sig.removeEventListener('abort', onAbort))
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const fn of cleanups) fn()
    },
  }
}

function createTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal
  cleanup: () => void
} {
  const timeoutController = new AbortController()
  const timer = globalThis.setTimeout(() => {
    timeoutController.abort(new Error(`MCP request timed out after ${Math.round(timeoutMs / 1000)}s`))
  }, timeoutMs)

  const combined = combineSignals([timeoutController.signal, externalSignal])
  return {
    signal: combined.signal,
    cleanup: () => {
      globalThis.clearTimeout(timer)
      combined.cleanup()
    },
  }
}

/**
 * Remove Chrome's injected Origin & Sec-Fetch-* headers during MCP requests so
 * servers enforcing Origin / DNS-rebinding checks do not reject extension traffic.
 */
async function fetchWithExtensionHeaders(url: string, init: RequestInit): Promise<Response> {
  const hasDnr =
    typeof chrome !== 'undefined' &&
    !!chrome.declarativeNetRequest?.updateDynamicRules &&
    !!chrome.runtime?.id

  if (!hasDnr) {
    return fetch(url, init)
  }

  let ruleId: number | null = null
  try {
    const origin = new URL(url).origin
    ruleId = nextMcpDnrRuleId++
    if (nextMcpDnrRuleId > 99999) {
      nextMcpDnrRuleId = 50000
    }

    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [],
      addRules: [
        {
          id: ruleId,
          priority: 2,
          action: {
            type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
            requestHeaders: [
              { header: 'origin', operation: chrome.declarativeNetRequest.HeaderOperation.REMOVE },
              { header: 'sec-fetch-mode', operation: chrome.declarativeNetRequest.HeaderOperation.REMOVE },
              { header: 'sec-fetch-site', operation: chrome.declarativeNetRequest.HeaderOperation.REMOVE },
              { header: 'sec-fetch-dest', operation: chrome.declarativeNetRequest.HeaderOperation.REMOVE },
            ],
          },
          condition: {
            initiatorDomains: [chrome.runtime.id],
            urlFilter: `|${origin}/`,
            resourceTypes: [chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST],
          },
        },
      ],
    })
  } catch {
    ruleId = null
  }

  try {
    return await fetch(url, init)
  } finally {
    if (ruleId !== null) {
      void chrome.declarativeNetRequest
        .updateDynamicRules({ removeRuleIds: [ruleId], addRules: [] })
        .catch(() => {})
    }
  }
}

function buildCustomHeaders(rawHeaders?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {}
  const normalized = normalizeHeaders(rawHeaders)
  if (!normalized) return headers

  for (const [key, value] of Object.entries(normalized)) {
    const lower = key.toLowerCase()
    if (lower === 'content-type' || lower === 'accept' || lower === 'mcp-session-id') {
      continue
    }
    headers[key] = value
  }
  return headers
}

async function readResponseErrorText(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim()
    if (text) {
      return text.length > 300 ? `${text.slice(0, 300)}...` : text
    }
  } catch {
    // Ignore body read error
  }
  return response.statusText || `HTTP ${response.status}`
}

function unwrapJsonRpcResponse(payload: JsonRpcResponse): unknown {
  if (payload.error) {
    throw new Error(payload.error.message || `MCP JSON-RPC error (${payload.error.code ?? -1})`)
  }
  return payload.result
}

export class McpClient {
  private readonly server: McpServerConfig
  private readonly customHeaders: Record<string, string>
  private requestSeq = 0
  private connected = false
  private sessionId: string | null = null
  private negotiatedProtocolVersion = MCP_PROTOCOL_VERSION
  private serverInfo: McpInitializeResult['serverInfo'] | undefined

  // Legacy SSE transport state
  private sseEndpointUrl: string | null = null
  private sseAbortController: AbortController | null = null
  private sseLoopPromise: Promise<void> | null = null
  private pendingRpc = new Map<number, PendingRpc>()

  constructor(server: McpServerConfig) {
    this.server = server
    this.customHeaders = buildCustomHeaders(server.headers)
  }

  get info(): McpInitializeResult {
    return {
      protocolVersion: this.negotiatedProtocolVersion,
      serverInfo: this.serverInfo,
    }
  }

  async connect(signal?: AbortSignal): Promise<McpInitializeResult> {
    if (this.connected) {
      return this.info
    }

    if (this.server.transport === 'sse') {
      await this.openSseChannel(signal)
    }

    const initTimeoutMs = DEFAULT_MCP_CONNECT_TIMEOUT_SEC * 1000
    const rawInit = (await this.sendRpc(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: {
          name: 'OrangeSideBar',
          version: pkg.version,
        },
      },
      initTimeoutMs,
      signal
    )) as McpInitializeResult | undefined

    if (rawInit?.protocolVersion) {
      this.negotiatedProtocolVersion = rawInit.protocolVersion
    }
    if (rawInit?.serverInfo) {
      this.serverInfo = rawInit.serverInfo
    }

    await this.sendNotification('notifications/initialized', undefined, signal)
    this.connected = true
    return this.info
  }

  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    if (!this.connected) {
      await this.connect(signal)
    }

    const tools: McpToolInfo[] = []
    let cursor: string | undefined

    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const timeoutMs = (this.server.toolTimeoutSec || DEFAULT_MCP_TOOL_TIMEOUT_SEC) * 1000
      const res = (await this.sendRpc(
        'tools/list',
        cursor ? { cursor } : {},
        timeoutMs,
        signal
      )) as { tools?: unknown[]; nextCursor?: string } | undefined

      const batch = Array.isArray(res?.tools) ? res.tools : []
      for (const item of batch) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const name = typeof rec.name === 'string' ? rec.name.trim() : ''
        if (!name) continue
        tools.push({
          name,
          description: typeof rec.description === 'string' ? rec.description : undefined,
          inputSchema:
            rec.inputSchema && typeof rec.inputSchema === 'object' && !Array.isArray(rec.inputSchema)
              ? (rec.inputSchema as Record<string, unknown>)
              : undefined,
        })
      }

      if (!res?.nextCursor || typeof res.nextCursor !== 'string') {
        break
      }
      cursor = res.nextCursor
    }

    return tools
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (!this.connected) {
      await this.connect(signal)
    }

    const effectiveTimeoutMs =
      timeoutMs ?? (this.server.toolTimeoutSec || DEFAULT_MCP_TOOL_TIMEOUT_SEC) * 1000

    try {
      return await this.sendRpc(
        'tools/call',
        { name, arguments: args },
        effectiveTimeoutMs,
        signal
      )
    } catch (err) {
      // Streamable HTTP session may expire server-side (404); re-initialize once and retry.
      if (this.server.transport === 'http' && err instanceof HttpStatusError && err.status === 404) {
        this.connected = false
        this.sessionId = null
        await this.connect(signal)
        return await this.sendRpc(
          'tools/call',
          { name, arguments: args },
          effectiveTimeoutMs,
          signal
        )
      }
      throw err
    }
  }

  async close(): Promise<void> {
    this.connected = false

    if (this.server.transport === 'http' && this.sessionId) {
      const sid = this.sessionId
      this.sessionId = null
      try {
        await fetchWithExtensionHeaders(this.server.url, {
          method: 'DELETE',
          headers: {
            ...this.customHeaders,
            'Mcp-Session-Id': sid,
          },
        })
      } catch {
        // Best-effort session cleanup
      }
    }

    if (this.sseAbortController) {
      this.sseAbortController.abort()
      this.sseAbortController = null
    }
    this.sseEndpointUrl = null

    for (const [id, pending] of this.pendingRpc.entries()) {
      pending.reject(new Error('MCP SSE connection closed'))
      this.pendingRpc.delete(id)
    }

    if (this.sseLoopPromise) {
      try {
        await this.sseLoopPromise
      } catch {
        // Ignore stream shutdown errors
      }
      this.sseLoopPromise = null
    }
  }

  private nextId(): number {
    this.requestSeq += 1
    return this.requestSeq
  }

  private async sendRpc(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    externalSignal?: AbortSignal
  ): Promise<unknown> {
    const id = this.nextId()
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }

    if (this.server.transport === 'sse') {
      return this.sendSseRpc(id, payload, timeoutMs, externalSignal)
    }
    return this.sendStreamableHttpRpc(id, payload, timeoutMs, externalSignal)
  }

  private async sendNotification(
    method: string,
    params: Record<string, unknown> | undefined,
    externalSignal?: AbortSignal
  ): Promise<void> {
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    }

    const timeout = createTimeoutSignal(DEFAULT_MCP_CONNECT_TIMEOUT_SEC * 1000, externalSignal)
    try {
      if (this.server.transport === 'sse') {
        if (!this.sseEndpointUrl) return
        const res = await fetchWithExtensionHeaders(this.sseEndpointUrl, {
          method: 'POST',
          headers: {
            ...this.customHeaders,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify(payload),
          signal: timeout.signal,
        })
        if (!res.ok) {
          throw new HttpStatusError(res.status, await readResponseErrorText(res))
        }
        return
      }

      const headers: Record<string, string> = {
        ...this.customHeaders,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      }
      if (this.sessionId) {
        headers['Mcp-Session-Id'] = this.sessionId
      }

      const res = await fetchWithExtensionHeaders(this.server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: timeout.signal,
      })
      if (!res.ok && res.status !== 202 && res.status !== 204) {
        throw new HttpStatusError(res.status, await readResponseErrorText(res))
      }
    } finally {
      timeout.cleanup()
    }
  }

  private async sendStreamableHttpRpc(
    id: number,
    payload: JsonRpcRequest,
    timeoutMs: number,
    externalSignal?: AbortSignal
  ): Promise<unknown> {
    const timeout = createTimeoutSignal(timeoutMs, externalSignal)
    try {
      const headers: Record<string, string> = {
        ...this.customHeaders,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      }
      if (this.sessionId) {
        headers['Mcp-Session-Id'] = this.sessionId
      }

      const res = await fetchWithExtensionHeaders(this.server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: timeout.signal,
      })

      const nextSessionId = res.headers.get('mcp-session-id')
      if (nextSessionId) {
        this.sessionId = nextSessionId
      }

      if (!res.ok) {
        const msg = await readResponseErrorText(res)
        throw new HttpStatusError(res.status, `HTTP ${res.status}: ${msg}`)
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase()
      if (contentType.includes('text/event-stream')) {
        if (!res.body) {
          throw new Error('MCP server returned an empty event stream')
        }
        let matched: JsonRpcResponse | null = null
        let firstResponse: JsonRpcResponse | null = null

        await consumeSseStream(
          res.body,
          (ev) => {
            if (!ev.data.trim() || ev.data.trim() === '[DONE]') return
            try {
              const parsed = JSON.parse(ev.data) as JsonRpcResponse | JsonRpcResponse[]
              const items = Array.isArray(parsed) ? parsed : [parsed]
              for (const item of items) {
                if (!item || typeof item !== 'object') continue
                if (item.id === id) {
                  matched = item
                } else if (!firstResponse && (item.result !== undefined || item.error !== undefined)) {
                  firstResponse = item
                }
              }
            } catch {
              // Ignore non-JSON SSE events (e.g. notifications/logs)
            }
          },
          timeout.signal
        )

        const target = matched ?? firstResponse
        if (!target) {
          throw new Error(`No JSON-RPC response received for "${payload.method}"`)
        }
        return unwrapJsonRpcResponse(target)
      }

      const jsonText = await res.text()
      if (!jsonText.trim()) {
        return undefined
      }
      const parsed = JSON.parse(jsonText) as JsonRpcResponse | JsonRpcResponse[]
      const item = Array.isArray(parsed)
        ? parsed.find((entry) => entry?.id === id) ?? parsed[0]
        : parsed
      if (!item) {
        throw new Error(`Empty JSON-RPC response for "${payload.method}"`)
      }
      return unwrapJsonRpcResponse(item)
    } finally {
      timeout.cleanup()
    }
  }

  private async openSseChannel(externalSignal?: AbortSignal): Promise<void> {
    if (this.sseEndpointUrl) return

    const connectController = new AbortController()
    this.sseAbortController = connectController

    const connectTimeout = createTimeoutSignal(DEFAULT_MCP_CONNECT_TIMEOUT_SEC * 1000, externalSignal)
    const streamSignalCombined = combineSignals([connectController.signal, externalSignal])

    try {
      const res = await fetchWithExtensionHeaders(this.server.url, {
        method: 'GET',
        headers: {
          ...this.customHeaders,
          Accept: 'text/event-stream',
        },
        signal: streamSignalCombined.signal,
      })

      if (!res.ok) {
        throw new HttpStatusError(res.status, `HTTP ${res.status}: ${await readResponseErrorText(res)}`)
      }
      if (!res.body) {
        throw new Error('MCP SSE endpoint returned an empty response body')
      }

      const endpointPromise = new Promise<string>((resolve, reject) => {
        let settled = false

        const onAbort = () => {
          if (settled) return
          settled = true
          reject(
            connectTimeout.signal.reason instanceof Error
              ? connectTimeout.signal.reason
              : new Error('Timed out waiting for MCP SSE endpoint event')
          )
        }
        connectTimeout.signal.addEventListener('abort', onAbort, { once: true })

        this.sseLoopPromise = consumeSseStream(
          res.body!,
          (ev) => {
            if (ev.event === 'endpoint') {
              const rawEndpoint = ev.data.trim()
              if (!rawEndpoint) return
              try {
                const resolved = new URL(rawEndpoint, this.server.url).toString()
                this.sseEndpointUrl = resolved
                if (!settled) {
                  settled = true
                  connectTimeout.signal.removeEventListener('abort', onAbort)
                  resolve(resolved)
                }
              } catch (urlErr) {
                if (!settled) {
                  settled = true
                  connectTimeout.signal.removeEventListener('abort', onAbort)
                  reject(urlErr instanceof Error ? urlErr : new Error(String(urlErr)))
                }
              }
              return
            }

            if (ev.event === 'message' && ev.data.trim()) {
              try {
                const parsed = JSON.parse(ev.data) as JsonRpcResponse | JsonRpcResponse[]
                const items = Array.isArray(parsed) ? parsed : [parsed]
                for (const item of items) {
                  if (!item || typeof item !== 'object') continue
                  if (typeof item.id === 'number') {
                    const pending = this.pendingRpc.get(item.id)
                    if (pending) {
                      this.pendingRpc.delete(item.id)
                      try {
                        pending.resolve(unwrapJsonRpcResponse(item))
                      } catch (rpcErr) {
                        pending.reject(rpcErr instanceof Error ? rpcErr : new Error(String(rpcErr)))
                      }
                    }
                  }
                }
              } catch {
                // Ignore malformed SSE message
              }
            }
          },
          streamSignalCombined.signal
        )
          .catch((streamErr) => {
            const err = streamErr instanceof Error ? streamErr : new Error(String(streamErr))
            if (!settled) {
              settled = true
              connectTimeout.signal.removeEventListener('abort', onAbort)
              reject(err)
            }
            for (const [id, pending] of this.pendingRpc.entries()) {
              pending.reject(err)
              this.pendingRpc.delete(id)
            }
          })
          .finally(() => {
            streamSignalCombined.cleanup()
            if (!settled) {
              settled = true
              connectTimeout.signal.removeEventListener('abort', onAbort)
              reject(new Error('MCP SSE stream closed before sending endpoint event'))
            }
            for (const [id, pending] of this.pendingRpc.entries()) {
              pending.reject(new Error('MCP SSE stream closed unexpectedly'))
              this.pendingRpc.delete(id)
            }
          })
      })

      await endpointPromise
    } catch (err) {
      await this.close()
      throw err
    } finally {
      connectTimeout.cleanup()
    }
  }

  private async sendSseRpc(
    id: number,
    payload: JsonRpcRequest,
    timeoutMs: number,
    externalSignal?: AbortSignal
  ): Promise<unknown> {
    if (!this.sseEndpointUrl) {
      throw new Error('MCP SSE endpoint is not connected')
    }

    const timeout = createTimeoutSignal(timeoutMs, externalSignal)
    let pendingReject: ((err: Error) => void) | null = null

    const waitForSseReply = new Promise<unknown>((resolve, reject) => {
      pendingReject = reject
      this.pendingRpc.set(id, { resolve, reject })
    })

    const onTimeoutOrAbort = () => {
      this.pendingRpc.delete(id)
      const reason = timeout.signal.reason
      pendingReject?.(
        reason instanceof Error ? reason : new Error('MCP request aborted')
      )
    }
    timeout.signal.addEventListener('abort', onTimeoutOrAbort, { once: true })

    try {
      const res = await fetchWithExtensionHeaders(this.sseEndpointUrl, {
        method: 'POST',
        headers: {
          ...this.customHeaders,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(payload),
        signal: timeout.signal,
      })

      if (!res.ok && res.status !== 202) {
        this.pendingRpc.delete(id)
        throw new HttpStatusError(res.status, `HTTP ${res.status}: ${await readResponseErrorText(res)}`)
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase()
      if (res.status === 200 && contentType.includes('application/json')) {
        const text = await res.text()
        if (text.trim()) {
          this.pendingRpc.delete(id)
          const parsed = JSON.parse(text) as JsonRpcResponse
          return unwrapJsonRpcResponse(parsed)
        }
      }

      return await waitForSseReply
    } finally {
      timeout.signal.removeEventListener('abort', onTimeoutOrAbort)
      timeout.cleanup()
      this.pendingRpc.delete(id)
    }
  }
}

function truncateToolText(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text
  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n\n... [MCP output truncated at ${MAX_TOOL_OUTPUT_CHARS} chars]`
}

export function formatMcpToolCallResult(result: unknown): {
  ok: boolean
  text: string
  summary: string
} {
  if (!result || typeof result !== 'object') {
    const text = result === undefined ? '(empty result)' : String(result)
    return {
      ok: true,
      text: truncateToolText(text),
      summary: `${text.length} chars`,
    }
  }

  const record = result as Record<string, unknown>
  const isError = record.isError === true
  const chunks: string[] = []

  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (!block || typeof block !== 'object') continue
      const b = block as Record<string, unknown>
      if (b.type === 'text' && typeof b.text === 'string') {
        chunks.push(b.text)
      } else if (b.type === 'resource' && b.resource && typeof b.resource === 'object') {
        const res = b.resource as Record<string, unknown>
        const uri = typeof res.uri === 'string' ? res.uri : 'resource'
        if (typeof res.text === 'string') {
          chunks.push(`[Resource: ${uri}]\n${res.text}`)
        } else {
          chunks.push(`[Resource: ${uri} (${typeof res.mimeType === 'string' ? res.mimeType : 'binary'})]`)
        }
      } else if (b.type === 'resource_link') {
        const uri = typeof b.uri === 'string' ? b.uri : ''
        const name = typeof b.name === 'string' ? b.name : uri
        chunks.push(`[Resource Link: ${name}${uri && name !== uri ? ` (${uri})` : ''}]`)
      } else if (b.type === 'image' || b.type === 'audio') {
        const mime = typeof b.mimeType === 'string' ? b.mimeType : b.type
        chunks.push(`[${String(b.type)} content: ${mime}]`)
      } else {
        chunks.push(JSON.stringify(b))
      }
    }
  }

  if (record.structuredContent !== undefined) {
    try {
      chunks.push(JSON.stringify(record.structuredContent, null, 2))
    } catch {
      chunks.push(String(record.structuredContent))
    }
  }

  const combined =
    chunks.length > 0 ? chunks.join('\n\n') : JSON.stringify(record, null, 2)
  const finalText = truncateToolText(combined)
  const firstLine = finalText.split(/\r?\n/).find((l) => l.trim())?.trim() || ''
  const summary =
    firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine || (isError ? 'Tool error' : 'Done')

  return {
    ok: !isError,
    text: finalText,
    summary,
  }
}
