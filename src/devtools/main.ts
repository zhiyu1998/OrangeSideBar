import {
  DEVTOOLS_NETWORK_TARGET,
  STATIC_RESOURCE_TYPES,
  matchesStatusFilter,
  redactHeaders,
  type DevToolsNetworkDetailResponse,
  type DevToolsNetworkListResponse,
  type DevToolsNetworkMessage,
  type NetworkHeader,
  type NetworkRequestDetail,
} from '@/lib/agent/network'

const MAX_ENTRIES = 200
const MAX_STORED_REQUEST_BODY_CHARS = 65536
const MAX_STORED_RESPONSE_BODY_CHARS = 131072
const MAX_PRELOAD_RESPONSE_BYTES = 512 * 1024

interface StoredEntry {
  id: string
  signature: string
  detail: NetworkRequestDetail
  isBinary: boolean
  responseBodyLoaded: boolean
  rawRequest?: chrome.devtools.network.Request
}

const inspectedTabId = chrome.devtools?.inspectedWindow?.tabId

if (typeof inspectedTabId === 'number') {
  const entries: StoredEntry[] = []
  let nextId = 1

  function inferResourceType(entry: HARFormatEntry): string {
    const chromeType = (entry as HARFormatEntry & { _resourceType?: string })._resourceType
    if (typeof chromeType === 'string' && chromeType.trim()) {
      return chromeType.trim().toLowerCase()
    }

    const mime = (entry.response?.content?.mimeType || '').toLowerCase()
    const url = (entry.request?.url || '').toLowerCase()

    if (url.startsWith('ws://') || url.startsWith('wss://')) return 'websocket'
    if (mime.includes('json') || mime.includes('xml')) return 'fetch'
    if (mime.includes('html')) return 'document'
    if (mime.includes('javascript') || mime.includes('ecmascript')) return 'script'
    if (mime.includes('css')) return 'stylesheet'
    if (mime.startsWith('image/')) return 'image'
    if (mime.startsWith('font/') || /\.(woff2?|ttf|otf|eot)(\?|$)/.test(url)) return 'font'
    if (mime.startsWith('audio/') || mime.startsWith('video/')) return 'media'
    if (/\.(css)(\?|$)/.test(url)) return 'stylesheet'
    if (/\.(png|jpe?g|gif|webp|svg|ico|avif)(\?|$)/.test(url)) return 'image'
    if (/\.(m?js|ts)(\?|$)/.test(url)) return 'script'

    return 'other'
  }

  function isLikelyBinary(mimeType: string, resourceType: string): boolean {
    const mime = mimeType.toLowerCase()
    if (STATIC_RESOURCE_TYPES.has(resourceType) && resourceType !== 'stylesheet') {
      return true
    }
    return (
      mime.startsWith('image/') ||
      mime.startsWith('audio/') ||
      mime.startsWith('video/') ||
      mime.startsWith('font/') ||
      mime.includes('application/octet-stream') ||
      mime.includes('application/wasm') ||
      mime.includes('application/pdf') ||
      mime.includes('application/zip')
    )
  }

  function normalizeHeaders(
    items: Array<{ name: string; value: string }> | undefined
  ): NetworkHeader[] {
    if (!Array.isArray(items)) return []
    return items.map((item) => ({
      name: String(item.name ?? ''),
      value: String(item.value ?? ''),
    }))
  }

  function normalizeTimings(timings: HARFormatEntry['timings'] | undefined): Record<string, number> | undefined {
    if (!timings || typeof timings !== 'object') return undefined
    const out: Record<string, number> = {}
    for (const [key, val] of Object.entries(timings)) {
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        out[key] = val
      }
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  function extractRequestBody(entry: HARFormatEntry): NetworkRequestDetail['requestBody'] {
    const postData = entry.request?.postData
    if (!postData) return undefined

    let rawText = typeof postData.text === 'string' ? postData.text : ''
    if (!rawText && Array.isArray(postData.params) && postData.params.length > 0) {
      rawText = postData.params
        .map((p) => {
          const val = p.fileName ? `[file:${p.fileName}]` : p.value ?? ''
          return `${p.name}=${val}`
        })
        .join('&')
    }

    if (!rawText) return undefined

    const truncated = rawText.length > MAX_STORED_REQUEST_BODY_CHARS
    return {
      mimeType: postData.mimeType || undefined,
      text: truncated ? rawText.slice(0, MAX_STORED_REQUEST_BODY_CHARS) : rawText,
      truncated,
    }
  }

  function computeResponseSize(entry: HARFormatEntry): number {
    const contentSize = entry.response?.content?.size
    if (typeof contentSize === 'number' && contentSize >= 0) return contentSize
    const bodySize = entry.response?.bodySize
    if (typeof bodySize === 'number' && bodySize >= 0) return bodySize
    return -1
  }

  function computeRequestSize(entry: HARFormatEntry): number {
    const bodySize = entry.request?.bodySize
    const headersSize = entry.request?.headersSize
    if (typeof bodySize === 'number' && bodySize >= 0) {
      return bodySize + (typeof headersSize === 'number' && headersSize > 0 ? headersSize : 0)
    }
    if (typeof entry.request?.postData?.text === 'string') {
      return entry.request.postData.text.length
    }
    return -1
  }

  function buildSignature(entry: HARFormatEntry): string {
    return `${entry.startedDateTime}|${entry.request?.method}|${entry.request?.url}|${entry.response?.status}|${entry.time}`
  }

  function applyContentToStored(
    stored: StoredEntry,
    content: string | null | undefined,
    encoding: string | undefined
  ) {
    stored.responseBodyLoaded = true
    if (typeof content !== 'string') {
      stored.detail.responseBody = {
        text: '',
        encoding: encoding || '',
        unavailableReason: 'Response body is empty or was evicted by DevTools.',
      }
      stored.detail.hasResponseBody = false
      return
    }

    if (encoding === 'base64' && stored.isBinary) {
      stored.detail.responseBody = {
        text: '',
        encoding: 'base64',
        unavailableReason: 'Binary base64 response body omitted.',
      }
      stored.detail.hasResponseBody = false
      return
    }

    const truncated = content.length > MAX_STORED_RESPONSE_BODY_CHARS
    stored.detail.responseBody = {
      text: truncated ? content.slice(0, MAX_STORED_RESPONSE_BODY_CHARS) : content,
      encoding: encoding || '',
      truncated,
    }
    stored.detail.hasResponseBody = content.length > 0
  }

  function fetchContentWithTimeout(
    rawRequest: chrome.devtools.network.Request,
    timeoutMs = 1500
  ): Promise<{ content?: string; encoding?: string } | null> {
    return new Promise((resolve) => {
      let settled = false
      const timer = globalThis.setTimeout(() => {
        if (!settled) {
          settled = true
          resolve(null)
        }
      }, timeoutMs)

      try {
        rawRequest.getContent((content, encoding) => {
          if (settled) return
          settled = true
          globalThis.clearTimeout(timer)
          resolve({ content, encoding })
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

  function recordEntry(
    rawEntry: chrome.devtools.network.Request | HARFormatEntry,
    allowDuplicateCheck = false
  ) {
    const signature = buildSignature(rawEntry)
    if (allowDuplicateCheck && entries.some((item) => item.signature === signature)) {
      return
    }

    const id = `req_${nextId++}`
    const resourceType = inferResourceType(rawEntry)
    const mimeType = rawEntry.response?.content?.mimeType || ''
    const responseSize = computeResponseSize(rawEntry)
    const requestBody = extractRequestBody(rawEntry)
    const binary = isLikelyBinary(mimeType, resourceType)
    const canGetContent =
      typeof (rawEntry as chrome.devtools.network.Request).getContent === 'function'
    const rawRequest = canGetContent ? (rawEntry as chrome.devtools.network.Request) : undefined

    const embeddedText = rawEntry.response?.content?.text
    const embeddedEncoding = rawEntry.response?.content?.encoding

    const detail: NetworkRequestDetail = {
      id,
      method: (rawEntry.request?.method || 'GET').toUpperCase(),
      url: rawEntry.request?.url || '',
      resourceType,
      status: typeof rawEntry.response?.status === 'number' ? rawEntry.response.status : 0,
      statusText: rawEntry.response?.statusText || '',
      mimeType,
      startedDateTime: rawEntry.startedDateTime || '',
      timeMs: typeof rawEntry.time === 'number' && Number.isFinite(rawEntry.time) ? rawEntry.time : 0,
      requestSize: computeRequestSize(rawEntry),
      responseSize,
      hasRequestBody: !!requestBody,
      hasResponseBody: false,
      redirectURL: rawEntry.response?.redirectURL || undefined,
      serverIPAddress: rawEntry.serverIPAddress || undefined,
      timings: normalizeTimings(rawEntry.timings),
      queryString: normalizeHeaders(rawEntry.request?.queryString),
      requestHeaders: normalizeHeaders(rawEntry.request?.headers),
      responseHeaders: normalizeHeaders(rawEntry.response?.headers),
      requestBody,
    }

    const stored: StoredEntry = {
      id,
      signature,
      detail,
      isBinary: binary,
      responseBodyLoaded: false,
      rawRequest,
    }

    if (binary) {
      stored.responseBodyLoaded = true
      detail.responseBody = {
        text: '',
        encoding: '',
        unavailableReason: `Binary resource (${mimeType || resourceType}) omitted.`,
      }
    } else if (typeof embeddedText === 'string') {
      applyContentToStored(stored, embeddedText, embeddedEncoding)
    } else if (responseSize > MAX_PRELOAD_RESPONSE_BYTES) {
      detail.responseBody = {
        text: '',
        encoding: '',
        unavailableReason: `Response body exceeds ${MAX_PRELOAD_RESPONSE_BYTES} bytes preload limit.`,
      }
    } else if (rawRequest) {
      // Eagerly capture response body before DevTools discards older entries from memory
      try {
        rawRequest.getContent((content, encoding) => {
          applyContentToStored(stored, content, encoding)
        })
      } catch {
        // Ignore eager fetch failure; lazy getContent can still be attempted on detail lookup
      }
    } else {
      stored.responseBodyLoaded = true
      detail.responseBody = {
        text: '',
        encoding: '',
        unavailableReason: 'Response body unavailable from HAR snapshot.',
      }
    }

    entries.push(stored)
    while (entries.length > MAX_ENTRIES) {
      const evicted = entries.shift()
      if (evicted) {
        evicted.rawRequest = undefined
      }
    }
  }

  chrome.devtools.network.onRequestFinished.addListener((request) => {
    recordEntry(request, false)
  })

  chrome.devtools.network.getHAR((harLog) => {
    if (!harLog?.entries || !Array.isArray(harLog.entries)) return
    for (const entry of harLog.entries) {
      recordEntry(entry, true)
    }
  })

  chrome.runtime.onMessage.addListener((message: DevToolsNetworkMessage, _sender, sendResponse) => {
    if (!message || message.target !== DEVTOOLS_NETWORK_TARGET || message.tabId !== inspectedTabId) {
      return
    }

    if (message.command === 'list') {
      const {
        urlFilter,
        method,
        statusFilter,
        resourceType,
        includeStatic = false,
        limit = 30,
      } = message.params || {}

      const normalizedUrlFilter = urlFilter?.trim().toLowerCase()
      const normalizedMethod = method?.trim().toUpperCase()
      const normalizedResourceType = resourceType?.trim().toLowerCase()
      const clampedLimit = Math.min(Math.max(Number(limit) || 30, 1), 100)

      const matched = entries.filter(({ detail }) => {
        if (!includeStatic && !normalizedResourceType && STATIC_RESOURCE_TYPES.has(detail.resourceType)) {
          return false
        }
        if (normalizedResourceType && detail.resourceType.toLowerCase() !== normalizedResourceType) {
          return false
        }
        if (normalizedMethod && detail.method !== normalizedMethod) {
          return false
        }
        if (normalizedUrlFilter && !detail.url.toLowerCase().includes(normalizedUrlFilter)) {
          return false
        }
        if (!matchesStatusFilter(detail.status, statusFilter)) {
          return false
        }
        return true
      })

      // Return newest-first so the Agent sees the most recent requests immediately
      const recent = matched
        .slice(-clampedLimit)
        .reverse()
        .map(({ detail }) => ({
          id: detail.id,
          method: detail.method,
          url: detail.url,
          resourceType: detail.resourceType,
          status: detail.status,
          statusText: detail.statusText,
          mimeType: detail.mimeType,
          startedDateTime: detail.startedDateTime,
          timeMs: detail.timeMs,
          requestSize: detail.requestSize,
          responseSize: detail.responseSize,
          hasRequestBody: detail.hasRequestBody,
          hasResponseBody: detail.hasResponseBody,
        }))

      const response: DevToolsNetworkListResponse = {
        ok: true,
        totalCaptured: entries.length,
        matchedCount: matched.length,
        requests: recent,
      }
      sendResponse(response)
      return
    }

    if (message.command === 'detail') {
      void (async () => {
        const {
          requestId,
          maxBodyChars = 8000,
          includeSensitiveHeaders = false,
        } = message.params || {}

        const stored = entries.find((item) => item.id === requestId)
        if (!stored) {
          const notFound: DevToolsNetworkDetailResponse = {
            ok: false,
            error: `Request "${requestId}" was not found in the DevTools buffer (it may have been evicted or the ID is invalid).`,
          }
          sendResponse(notFound)
          return
        }

        if (!stored.responseBodyLoaded && stored.rawRequest && !stored.isBinary) {
          const fetched = await fetchContentWithTimeout(stored.rawRequest)
          if (fetched) {
            applyContentToStored(stored, fetched.content, fetched.encoding)
          }
        }

        const clampedBodyChars = Math.min(Math.max(Number(maxBodyChars) || 8000, 500), 30000)
        const reqHeaderResult = redactHeaders(stored.detail.requestHeaders, includeSensitiveHeaders)
        const resHeaderResult = redactHeaders(stored.detail.responseHeaders, includeSensitiveHeaders)
        const redactedSensitiveHeaders =
          !includeSensitiveHeaders &&
          (reqHeaderResult.redactedCount > 0 || resHeaderResult.redactedCount > 0)

        const detailCopy: NetworkRequestDetail = {
          ...stored.detail,
          requestHeaders: reqHeaderResult.headers,
          responseHeaders: resHeaderResult.headers,
          queryString: stored.detail.queryString.map((q) => ({ ...q })),
          timings: stored.detail.timings ? { ...stored.detail.timings } : undefined,
          requestBody: stored.detail.requestBody
            ? {
                mimeType: stored.detail.requestBody.mimeType,
                text: stored.detail.requestBody.text.slice(0, clampedBodyChars),
                truncated:
                  stored.detail.requestBody.truncated ||
                  stored.detail.requestBody.text.length > clampedBodyChars,
              }
            : undefined,
          responseBody: stored.detail.responseBody
            ? {
                ...stored.detail.responseBody,
                text: stored.detail.responseBody.text.slice(0, clampedBodyChars),
                truncated:
                  stored.detail.responseBody.truncated ||
                  stored.detail.responseBody.text.length > clampedBodyChars,
              }
            : undefined,
        }

        const response: DevToolsNetworkDetailResponse = {
          ok: true,
          detail: detailCopy,
          redactedSensitiveHeaders,
        }
        sendResponse(response)
      })()

      return true
    }
  })
}
