export const DEVTOOLS_NETWORK_TARGET = 'devtools-network' as const

export const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
  'x-xsrf-token',
])

export const STATIC_RESOURCE_TYPES = new Set([
  'image',
  'font',
  'stylesheet',
  'media',
])

export interface NetworkHeader {
  name: string
  value: string
}

export interface NetworkRequestSummary {
  id: string
  method: string
  url: string
  resourceType: string
  status: number
  statusText: string
  mimeType: string
  startedDateTime: string
  timeMs: number
  requestSize: number
  responseSize: number
  hasRequestBody: boolean
  hasResponseBody: boolean
}

export interface NetworkRequestDetail extends NetworkRequestSummary {
  redirectURL?: string
  serverIPAddress?: string
  timings?: Record<string, number>
  queryString: NetworkHeader[]
  requestHeaders: NetworkHeader[]
  responseHeaders: NetworkHeader[]
  requestBody?: {
    mimeType?: string
    text: string
    truncated?: boolean
  }
  responseBody?: {
    text: string
    encoding: string
    truncated?: boolean
    unavailableReason?: string
  }
}

export interface ListNetworkRequestsParams {
  urlFilter?: string
  method?: string
  statusFilter?: string
  resourceType?: string
  includeStatic?: boolean
  limit?: number
}

export interface GetNetworkRequestDetailParams {
  requestId: string
  maxBodyChars?: number
  includeSensitiveHeaders?: boolean
}

export type DevToolsNetworkMessage =
  | {
      target: typeof DEVTOOLS_NETWORK_TARGET
      tabId: number
      command: 'list'
      params: ListNetworkRequestsParams
    }
  | {
      target: typeof DEVTOOLS_NETWORK_TARGET
      tabId: number
      command: 'detail'
      params: GetNetworkRequestDetailParams
    }

export type DevToolsNetworkListResponse =
  | {
      ok: true
      totalCaptured: number
      matchedCount: number
      requests: NetworkRequestSummary[]
    }
  | {
      ok: false
      error: string
    }

export type DevToolsNetworkDetailResponse =
  | {
      ok: true
      detail: NetworkRequestDetail
      redactedSensitiveHeaders: boolean
    }
  | {
      ok: false
      error: string
    }

export function redactHeaders(
  headers: NetworkHeader[],
  includeSensitive: boolean
): { headers: NetworkHeader[]; redactedCount: number } {
  if (includeSensitive) {
    return { headers: headers.map((h) => ({ ...h })), redactedCount: 0 }
  }

  let redactedCount = 0
  const sanitized = headers.map((header) => {
    if (SENSITIVE_HEADER_NAMES.has(header.name.trim().toLowerCase())) {
      redactedCount += 1
      return { name: header.name, value: '[REDACTED]' }
    }
    return { ...header }
  })

  return { headers: sanitized, redactedCount }
}

export function matchesStatusFilter(status: number, filter?: string): boolean {
  const normalized = filter?.trim().toLowerCase()
  if (!normalized) return true

  if (normalized === 'error') {
    return status === 0 || status >= 400
  }

  if (/^[1-5]xx$/.test(normalized)) {
    const prefix = Number.parseInt(normalized[0], 10)
    return Math.floor(status / 100) === prefix
  }

  if (/^\d{1,3}$/.test(normalized)) {
    return status === Number.parseInt(normalized, 10)
  }

  return String(status).includes(normalized)
}

const DEVTOOLS_NOT_OPEN_ERROR =
  'Chrome DevTools is not open for this tab, so chrome.devtools.network has no active capture session. Ask the user to open DevTools (press F12 or Ctrl+Shift+I / Cmd+Option+I) on the target tab, reload or trigger the request, and try again.'

export async function sendDevToolsNetworkMessage<T>(
  message: DevToolsNetworkMessage,
  timeoutMs = 3000
): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false
    const timer = globalThis.setTimeout(() => {
      if (!settled) {
        settled = true
        resolve(null)
      }
    }, timeoutMs)

    try {
      chrome.runtime.sendMessage(message, (response: T | undefined) => {
        if (settled) return
        settled = true
        globalThis.clearTimeout(timer)
        const lastError = chrome.runtime.lastError
        if (lastError || response === undefined) {
          resolve(null)
          return
        }
        resolve(response)
      })
    } catch {
      if (!settled) {
        settled = true
        globalThis.clearTimeout(timer)
        resolve(null)
      }
    }
  })
}

export async function listDevToolsNetworkRequests(
  tabId: number,
  params: ListNetworkRequestsParams
): Promise<DevToolsNetworkListResponse> {
  const response = await sendDevToolsNetworkMessage<DevToolsNetworkListResponse>({
    target: DEVTOOLS_NETWORK_TARGET,
    tabId,
    command: 'list',
    params,
  })

  if (!response) {
    return { ok: false, error: DEVTOOLS_NOT_OPEN_ERROR }
  }

  return response
}

export async function getDevToolsNetworkRequestDetail(
  tabId: number,
  params: GetNetworkRequestDetailParams
): Promise<DevToolsNetworkDetailResponse> {
  const response = await sendDevToolsNetworkMessage<DevToolsNetworkDetailResponse>({
    target: DEVTOOLS_NETWORK_TARGET,
    tabId,
    command: 'detail',
    params,
  })

  if (!response) {
    return { ok: false, error: DEVTOOLS_NOT_OPEN_ERROR }
  }

  return response
}

function truncateUrlForList(url: string, maxLen = 160): string {
  if (url.length <= maxLen) return url
  return `${url.slice(0, maxLen - 3)}...`
}

function formatBytes(bytes: number): string {
  if (bytes < 0) return 'unknown'
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`
}

export function formatNetworkListForLLM(res: DevToolsNetworkListResponse): string {
  if (!res.ok) {
    return `Error: ${res.error}`
  }

  if (res.requests.length === 0) {
    return [
      `DevTools Network Buffer: ${res.totalCaptured} captured total, 0 matched current filter.`,
      'Tip: If requests occurred before DevTools was opened, ask the user to reload the page or re-trigger the action while DevTools remains open. If looking for CSS/images/fonts, pass include_static: true.',
    ].join('\n')
  }

  const lines = [
    `DevTools Network Requests (showing ${res.requests.length} of ${res.matchedCount} matched; ${res.totalCaptured} captured total, newest first):`,
    '',
  ]

  for (const req of res.requests) {
    const statusLabel = req.status === 0 ? 'FAILED/0' : String(req.status)
    const bodyFlags = [
      req.hasRequestBody ? 'reqBody' : null,
      req.hasResponseBody ? 'resBody' : null,
    ]
      .filter(Boolean)
      .join(',')
    const meta = [
      req.resourceType || 'other',
      req.mimeType || undefined,
      `${Math.round(req.timeMs)}ms`,
      formatBytes(req.responseSize),
      bodyFlags || undefined,
    ]
      .filter(Boolean)
      .join(' | ')

    lines.push(`[${req.id}] ${req.method} ${statusLabel} ${truncateUrlForList(req.url)} (${meta})`)
  }

  return lines.join('\n')
}

function formatHeaderSection(title: string, headers: NetworkHeader[]): string[] {
  if (headers.length === 0) {
    return [`${title}: (none)`]
  }
  return [
    `${title} (${headers.length}):`,
    ...headers.map((h) => `  ${h.name}: ${h.value}`),
  ]
}

export function formatNetworkDetailForLLM(res: DevToolsNetworkDetailResponse): string {
  if (!res.ok) {
    return `Error: ${res.error}`
  }

  const d = res.detail
  const lines: string[] = [
    `Request [${d.id}]`,
    `URL: ${d.url}`,
    `Method: ${d.method}`,
    `Status: ${d.status} ${d.statusText || ''}`.trim(),
    `Resource Type: ${d.resourceType || 'other'}`,
    `MIME Type: ${d.mimeType || '(unknown)'}`,
    `Started: ${d.startedDateTime}`,
    `Duration: ${Math.round(d.timeMs)}ms (request=${formatBytes(d.requestSize)}, response=${formatBytes(d.responseSize)})`,
  ]

  if (d.redirectURL) lines.push(`Redirect URL: ${d.redirectURL}`)
  if (d.serverIPAddress) lines.push(`Server IP: ${d.serverIPAddress}`)
  if (res.redactedSensitiveHeaders) {
    lines.push('Privacy Note: Sensitive headers (Cookie, Authorization, API keys, etc.) are redacted.')
  }

  if (d.timings && Object.keys(d.timings).length > 0) {
    const timingParts = Object.entries(d.timings).map(([k, v]) => `${k}=${Math.round(v)}ms`)
    lines.push(`Timings: ${timingParts.join(', ')}`)
  }

  lines.push('', ...formatHeaderSection('Query Parameters', d.queryString))
  lines.push('', ...formatHeaderSection('Request Headers', d.requestHeaders))

  lines.push('')
  if (d.requestBody) {
    const meta = [d.requestBody.mimeType, d.requestBody.truncated ? 'truncated' : null]
      .filter(Boolean)
      .join(', ')
    lines.push(`Request Body${meta ? ` (${meta})` : ''}:`)
    lines.push(d.requestBody.text || '(empty)')
  } else {
    lines.push('Request Body: (none)')
  }

  lines.push('', ...formatHeaderSection('Response Headers', d.responseHeaders))

  lines.push('')
  if (d.responseBody) {
    if (d.responseBody.unavailableReason && !d.responseBody.text) {
      lines.push(`Response Body: (${d.responseBody.unavailableReason})`)
    } else {
      const meta = [
        d.responseBody.encoding || 'text',
        d.responseBody.truncated ? 'truncated' : null,
      ]
        .filter(Boolean)
        .join(', ')
      lines.push(`Response Body (${meta}):`)
      lines.push(d.responseBody.text || '(empty)')
      if (d.responseBody.truncated) {
        lines.push('...[response body truncated]')
      }
    }
  } else {
    lines.push('Response Body: (unavailable)')
  }

  return lines.join('\n')
}
