/**
 * Google Gemini Provider Implementation
 * Supports official Gemini API (v1beta) and Gemini-compatible proxy endpoints
 */

import { BaseLLMProvider } from './base'
import type {
  ChatParams,
  StreamChunk,
  ModelInfo,
  ChatCompletionResult,
  ChatMessage,
  ContentPart,
  ToolDefinition,
  ToolCall,
} from './types'
import type { ProviderId, ReasoningEffort } from '@/types/provider'

export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com'

export function normalizeGeminiApiBase(baseUrl?: string): string {
  const trimmed = (baseUrl || '').trim().replace(/\/+$/, '')
  if (!trimmed) {
    return `${DEFAULT_GEMINI_BASE_URL}/v1beta`
  }

  const withoutModels = trimmed.replace(/\/models$/i, '').replace(/\/+$/, '')
  if (/\/v1(?:alpha|beta\d*)?$/i.test(withoutModels)) {
    return withoutModels
  }

  return `${withoutModels}/v1beta`
}

type ProxyMsg =
  | { type: 'status'; status: number; statusText: string; headers: Record<string, string> }
  | { type: 'chunk'; data: string }
  | { type: 'done' }
  | { type: 'error'; message: string }

interface GeminiPart {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  thought_signature?: string
  inlineData?: {
    mimeType: string
    data: string
  }
  functionCall?: {
    id?: string
    name: string
    args?: Record<string, unknown>
  }
  functionResponse?: {
    id?: string
    name: string
    response: Record<string, unknown>
  }
}

interface GeminiContent {
  role?: 'user' | 'model'
  parts: GeminiPart[]
}

interface GeminiThinkingConfig {
  includeThoughts?: boolean
  thinkingLevel?: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH'
  thinkingBudget?: number
}

interface GeminiGenerationConfig {
  temperature?: number
  topP?: number
  maxOutputTokens?: number
  thinkingConfig?: GeminiThinkingConfig
}

interface GeminiFunctionDeclaration {
  name: string
  description: string
  parameters?: Record<string, unknown>
}

interface GeminiResponseCandidate {
  content?: GeminiContent
  finishReason?: string
}

interface GeminiUsageMetadata {
  promptTokenCount?: number
  candidatesTokenCount?: number
  totalTokenCount?: number
}

interface GeminiGenerateContentResponse {
  candidates?: GeminiResponseCandidate[]
  promptFeedback?: {
    blockReason?: string
    blockReasonMessage?: string
  }
  usageMetadata?: GeminiUsageMetadata
  error?: {
    code?: number
    message?: string
    status?: string
  }
}

interface GeminiModelEntry {
  name?: string
  id?: string
  displayName?: string
  display_name?: string
  inputTokenLimit?: number
  outputTokenLimit?: number
  supportedGenerationMethods?: string[]
}

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  'additionalProperties',
  '$schema',
  '$id',
  '$defs',
  'definitions',
  'default',
  'examples',
  'title',
])

const THINKING_BUDGET_BY_EFFORT: Record<Exclude<ReasoningEffort, 'auto' | 'none'>, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
}

const SAFETY_BLOCK_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
])

const NON_CHAT_MODEL_PATTERN = /(?:image|tts|embedding|imagen|veo|aqa)/i

export class GeminiProvider extends BaseLLMProvider {
  readonly providerId: ProviderId = 'google'
  readonly providerName = 'Google Gemini'

  private getApiBase(): string {
    return normalizeGeminiApiBase(this.config?.baseUrl)
  }

  private buildModelEndpoint(
    modelId: string,
    action: 'streamGenerateContent' | 'generateContent'
  ): string {
    const apiBase = this.getApiBase()
    const cleanModel = modelId.trim().replace(/^models\//i, '')
    const encodedModel = cleanModel
      .split('/')
      .filter((segment) => segment.length > 0)
      .map((segment) => encodeURIComponent(segment))
      .join('/')

    const suffix = action === 'streamGenerateContent' ? '?alt=sse' : ''
    return `${apiBase}/models/${encodedModel}:${action}${suffix}`
  }

  private isOfficialOrLocalHost(urlString: string): boolean {
    try {
      const { hostname } = new URL(urlString)
      const lower = hostname.toLowerCase()
      return (
        lower === 'generativelanguage.googleapis.com' ||
        lower.endsWith('.googleapis.com') ||
        lower === 'localhost' ||
        lower === '127.0.0.1' ||
        lower === '[::1]' ||
        lower === '::1'
      )
    } catch {
      return false
    }
  }

  private async fetchWithProxyIfNeeded(url: string, init: RequestInit): Promise<Response> {
    this.ensureConfigured()

    const headers: Record<string, string> = {}
    new Headers(init.headers ?? {}).forEach((value, key) => {
      headers[key] = value
    })
    headers['x-goog-api-key'] = this.config!.apiKey.trim()

    const hasChromeProxy =
      typeof chrome !== 'undefined' &&
      typeof chrome.runtime?.connect === 'function'

    if (this.isOfficialOrLocalHost(url) || !hasChromeProxy) {
      return fetch(url, {
        ...init,
        headers,
      })
    }

    if (init.signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError')
    }

    return new Promise<Response>((resolve, reject) => {
      const port = chrome.runtime.connect({ name: 'llm-proxy' })
      const enc = new TextEncoder()
      let streamController!: ReadableStreamDefaultController<Uint8Array>
      let resolved = false
      let closed = false

      const cleanupListeners = () => {
        init.signal?.removeEventListener('abort', onAbort)
      }

      const closeStream = () => {
        if (closed) return
        closed = true
        try {
          streamController.close()
        } catch {
          // Ignore if already closed
        }
      }

      const errorStream = (err: Error) => {
        if (closed) return
        closed = true
        try {
          streamController.error(err)
        } catch {
          // Ignore if already closed
        }
      }

      const onAbort = () => {
        cleanupListeners()
        if (!resolved) {
          resolved = true
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        } else {
          errorStream(new DOMException('The operation was aborted.', 'AbortError'))
        }
        try {
          port.disconnect()
        } catch {
          // Ignore disconnect errors
        }
      }

      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          streamController = controller
        },
      })

      init.signal?.addEventListener('abort', onAbort, { once: true })

      port.onDisconnect.addListener(() => {
        cleanupListeners()
        if (!resolved) {
          resolved = true
          if (init.signal?.aborted) {
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          } else {
            reject(new Error('Background proxy disconnected'))
          }
          return
        }
        closeStream()
      })

      port.onMessage.addListener((msg: ProxyMsg) => {
        if (msg.type === 'status') {
          if (!resolved) {
            resolved = true
            resolve(
              new Response(stream, {
                status: msg.status,
                statusText: msg.statusText,
                headers: msg.headers,
              })
            )
          }
        } else if (msg.type === 'chunk') {
          if (!closed) {
            streamController.enqueue(enc.encode(msg.data))
          }
        } else if (msg.type === 'done') {
          cleanupListeners()
          closeStream()
          try {
            port.disconnect()
          } catch {
            // Ignore
          }
        } else if (msg.type === 'error') {
          cleanupListeners()
          const err = new Error(msg.message)
          if (!resolved) {
            resolved = true
            reject(err)
          } else {
            errorStream(err)
          }
          try {
            port.disconnect()
          } catch {
            // Ignore
          }
        }
      })

      const { signal: _signal, ...serializableInit } = init
      port.postMessage({
        url,
        options: {
          ...serializableInit,
          headers,
        },
      })
    })
  }

  private safeParseJsonObject(raw: string): Record<string, unknown> {
    if (!raw || !raw.trim()) return {}
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch {
      return {}
    }
  }

  private extractTextFromContent(content: string | ContentPart[]): string {
    if (typeof content === 'string') return content
    return content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
  }

  private extractSystemInstruction(
    messages: ChatMessage[],
    systemPrompt?: string
  ): GeminiContent | undefined {
    const segments: string[] = []

    if (systemPrompt && systemPrompt.trim()) {
      segments.push(systemPrompt.trim())
    }

    for (const msg of messages) {
      if (msg.role !== 'system') continue
      const text = this.extractTextFromContent(msg.content).trim()
      if (text) {
        segments.push(text)
      }
    }

    if (segments.length === 0) return undefined

    return {
      parts: [{ text: segments.join('\n\n') }],
    }
  }

  private convertMessages(messages: ChatMessage[]): GeminiContent[] {
    const rawContents: GeminiContent[] = []
    const callIdToName = new Map<string, string>()

    for (const msg of messages) {
      if (msg.role === 'system') continue

      if (msg.role === 'tool') {
        const resolvedName =
          msg.toolName ||
          (msg.toolCallId ? callIdToName.get(msg.toolCallId) : undefined) ||
          'tool'
        const serverId =
          msg.toolCallId && !msg.toolCallId.startsWith('gemini_local_')
            ? msg.toolCallId
            : undefined
        const resultText =
          typeof msg.content === 'string'
            ? msg.content
            : JSON.stringify(msg.content)

        rawContents.push({
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: resolvedName,
                response: { result: resultText },
                ...(serverId ? { id: serverId } : {}),
              },
            },
          ],
        })
        continue
      }

      if (msg.role === 'assistant') {
        const parts: GeminiPart[] = []
        const text = this.extractTextFromContent(msg.content)

        if (text) {
          parts.push({ text })
        }

        if (msg.toolCalls && msg.toolCalls.length > 0) {
          for (const tc of msg.toolCalls) {
            if (tc.id) {
              callIdToName.set(tc.id, tc.name)
            }
            const serverId =
              tc.id && !tc.id.startsWith('gemini_local_') ? tc.id : undefined

            parts.push({
              functionCall: {
                name: tc.name,
                args: this.safeParseJsonObject(tc.arguments),
                ...(serverId ? { id: serverId } : {}),
              },
              ...(tc.thoughtSignature
                ? { thoughtSignature: tc.thoughtSignature }
                : {}),
            })
          }
        }

        if (parts.length > 0) {
          rawContents.push({
            role: 'model',
            parts,
          })
        }
        continue
      }

      // User message
      const parts: GeminiPart[] = []
      if (typeof msg.content === 'string') {
        if (msg.content) {
          parts.push({ text: msg.content })
        }
      } else {
        for (const part of msg.content) {
          if (part.type === 'text') {
            if (part.text) {
              parts.push({ text: part.text })
            }
          } else {
            parts.push({
              inlineData: {
                mimeType: part.source.media_type,
                data: part.source.data,
              },
            })
          }
        }
      }

      if (parts.length > 0) {
        rawContents.push({
          role: 'user',
          parts,
        })
      }
    }

    // Merge consecutive turns with the same role
    const merged: GeminiContent[] = []
    for (const item of rawContents) {
      const prev = merged[merged.length - 1]
      if (prev && prev.role === item.role) {
        prev.parts.push(...item.parts)
      } else {
        merged.push({
          role: item.role,
          parts: [...item.parts],
        })
      }
    }

    return merged
  }

  private sanitizeSchema(schema: unknown): Record<string, unknown> {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      return {}
    }

    const input = schema as Record<string, unknown>
    const output: Record<string, unknown> = {}

    for (const [key, value] of Object.entries(input)) {
      if (UNSUPPORTED_SCHEMA_KEYS.has(key)) continue

      if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
        const props: Record<string, unknown> = {}
        for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
          props[propName] = this.sanitizeSchema(propSchema)
        }
        output.properties = props
        continue
      }

      if (key === 'items') {
        if (Array.isArray(value)) {
          output.items = value.map((item) => this.sanitizeSchema(item))
        } else if (value && typeof value === 'object') {
          output.items = this.sanitizeSchema(value)
        }
        continue
      }

      if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
        output[key] = value.map((item) => this.sanitizeSchema(item))
        continue
      }

      if (value && typeof value === 'object' && !Array.isArray(value)) {
        output[key] = this.sanitizeSchema(value)
      } else {
        output[key] = value
      }
    }

    return output
  }

  private convertTools(
    tools?: ToolDefinition[]
  ): Array<{ functionDeclarations: GeminiFunctionDeclaration[] }> | undefined {
    if (!tools || tools.length === 0) return undefined

    return [
      {
        functionDeclarations: tools.map((tool) => {
          const sanitized = this.sanitizeSchema(tool.parameters || {})
          return {
            name: tool.name,
            description: tool.description,
            ...(Object.keys(sanitized).length > 0 ? { parameters: sanitized } : {}),
          }
        }),
      },
    ]
  }

  private convertToolChoice(
    toolChoice: ChatParams['toolChoice'],
    hasTools: boolean
  ): { functionCallingConfig: { mode: 'AUTO' | 'NONE' | 'ANY' } } | undefined {
    if (!hasTools || !toolChoice) return undefined
    if (toolChoice === 'none') {
      return { functionCallingConfig: { mode: 'NONE' } }
    }
    if (toolChoice === 'required') {
      return { functionCallingConfig: { mode: 'ANY' } }
    }
    return { functionCallingConfig: { mode: 'AUTO' } }
  }

  private getThinkingConfig(
    modelId: string,
    effort: ReasoningEffort | undefined,
    maxTokens: number | undefined
  ): GeminiThinkingConfig | undefined {
    const lower = modelId.trim().replace(/^models\//i, '').toLowerCase()
    if (!lower || NON_CHAT_MODEL_PATTERN.test(lower)) {
      return undefined
    }

    // Gemini 3 / 4 series uses thinkingLevel
    if (/(?:^|\/)gemini-[34](?:\.\d+)?/.test(lower)) {
      const isPro = lower.includes('-pro')
      const isGemini30Pro = /(?:^|\/)gemini-3(?:\.0)?-pro/.test(lower)

      if (!effort || effort === 'auto') {
        return { includeThoughts: true }
      }
      if (effort === 'none') {
        return {
          thinkingLevel: isPro ? 'LOW' : 'MINIMAL',
          includeThoughts: false,
        }
      }
      if (effort === 'minimal') {
        return {
          thinkingLevel: isPro ? 'LOW' : 'MINIMAL',
          includeThoughts: true,
        }
      }
      if (effort === 'low') {
        return { thinkingLevel: 'LOW', includeThoughts: true }
      }
      if (effort === 'medium') {
        return {
          thinkingLevel: isGemini30Pro ? 'HIGH' : 'MEDIUM',
          includeThoughts: true,
        }
      }
      return { thinkingLevel: 'HIGH', includeThoughts: true }
    }

    // Gemini 2.5 series uses thinkingBudget
    if (/(?:^|\/)gemini-2\.5/.test(lower)) {
      const isPro = lower.includes('-pro')

      if (!effort || effort === 'auto') {
        return { includeThoughts: true }
      }
      if (effort === 'none') {
        return {
          thinkingBudget: isPro ? 128 : 0,
          includeThoughts: false,
        }
      }

      const requestedBudget = THINKING_BUDGET_BY_EFFORT[effort]
      let budget = requestedBudget

      if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 256) {
        const cap =
          maxTokens > 2048
            ? maxTokens - 1024
            : Math.floor(maxTokens * 0.6)
        budget = Math.max(128, Math.min(requestedBudget, cap))
      }

      return {
        thinkingBudget: budget,
        includeThoughts: true,
      }
    }

    return undefined
  }

  private buildGenerationConfig(params: ChatParams): GeminiGenerationConfig | undefined {
    const config: GeminiGenerationConfig = {}

    if (typeof params.temperature === 'number' && Number.isFinite(params.temperature)) {
      config.temperature = params.temperature
    }
    if (typeof params.topP === 'number' && Number.isFinite(params.topP)) {
      config.topP = params.topP
    }
    if (
      typeof params.maxTokens === 'number' &&
      Number.isFinite(params.maxTokens) &&
      params.maxTokens > 0
    ) {
      config.maxOutputTokens = params.maxTokens
    }

    const thinkingConfig = this.getThinkingConfig(
      params.model,
      params.reasoningEffort,
      params.maxTokens
    )
    if (thinkingConfig) {
      config.thinkingConfig = thinkingConfig
    }

    return Object.keys(config).length > 0 ? config : undefined
  }

  private buildRequestBody(params: ChatParams): Record<string, unknown> {
    const systemInstruction = this.extractSystemInstruction(
      params.messages,
      params.systemPrompt
    )
    const contents = this.convertMessages(params.messages)
    const generationConfig = this.buildGenerationConfig(params)
    const tools = this.convertTools(params.tools)
    const toolConfig = this.convertToolChoice(params.toolChoice, !!tools)

    return {
      contents,
      ...(systemInstruction ? { systemInstruction } : {}),
      ...(generationConfig ? { generationConfig } : {}),
      ...(tools ? { tools } : {}),
      ...(toolConfig ? { toolConfig } : {}),
    }
  }

  private async extractErrorMessage(res: Response): Promise<string> {
    try {
      const raw = await res.text()
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as GeminiGenerateContentResponse
          if (parsed?.error?.message) {
            return parsed.error.message
          }
        } catch {
          return raw.slice(0, 500)
        }
      }
    } catch {
      // Ignore read errors
    }
    return `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`
  }

  private createToolCallFromPart(
    part: GeminiPart,
    counter: number
  ): ToolCall | null {
    if (!part.functionCall?.name) return null
    const signature = part.thoughtSignature ?? part.thought_signature
    const serverId = part.functionCall.id
    return {
      id: serverId || `gemini_local_${counter}_${Date.now()}`,
      name: part.functionCall.name,
      arguments: JSON.stringify(part.functionCall.args ?? {}),
      ...(signature ? { thoughtSignature: signature } : {}),
    }
  }

  /**
   * Streaming chat completion
   */
  async *chatStream(params: ChatParams): AsyncGenerator<StreamChunk, void, unknown> {
    const endpoint = this.buildModelEndpoint(params.model, 'streamGenerateContent')
    const body = this.buildRequestBody(params)

    try {
      const res = await this.fetchWithProxyIfNeeded(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: params.signal,
      })

      if (!res.ok) {
        const message = await this.extractErrorMessage(res)
        yield { type: 'error', content: message }
        return
      }

      if (!res.body) {
        yield { type: 'error', content: 'Empty response body from Gemini API' }
        return
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let rawBody = ''
      let sseDataEventCount = 0
      let emittedTextOrTool = false
      let lastFinishReason: string | undefined
      let lastBlockReason: string | undefined
      let toolCallCounter = 0

      const processPayload = (
        payload: GeminiGenerateContentResponse
      ): { chunks: StreamChunk[]; fatalError?: string } => {
        const chunks: StreamChunk[] = []

        if (payload.error?.message) {
          return { chunks, fatalError: payload.error.message }
        }

        if (payload.promptFeedback?.blockReason) {
          lastBlockReason =
            payload.promptFeedback.blockReasonMessage ||
            `Request blocked by Gemini (${payload.promptFeedback.blockReason})`
        }

        const candidate = payload.candidates?.[0]
        if (candidate?.finishReason) {
          lastFinishReason = candidate.finishReason
        }

        const parts = candidate?.content?.parts || []
        for (const part of parts) {
          if (part.functionCall) {
            toolCallCounter += 1
            const toolCall = this.createToolCallFromPart(part, toolCallCounter)
            if (toolCall) {
              emittedTextOrTool = true
              chunks.push({ type: 'tool_call', content: '', toolCall })
            }
            continue
          }

          if (typeof part.text === 'string' && part.text.length > 0) {
            if (part.thought === true) {
              chunks.push({ type: 'thinking', content: part.text })
            } else {
              emittedTextOrTool = true
              chunks.push({ type: 'text', content: part.text })
            }
          }
        }

        return { chunks }
      }

      const parseSseEventBlock = (block: string): string | null => {
        const lines = block.split(/\r?\n/)
        const dataLines: string[] = []
        for (const line of lines) {
          if (!line || line.startsWith(':')) continue
          if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart())
          }
        }
        if (dataLines.length === 0) return null
        return dataLines.join('\n').trim()
      }

      for (;;) {
        if (params.signal?.aborted) {
          yield { type: 'done', content: '' }
          return
        }

        const { done, value } = await reader.read()
        if (done) {
          const tail = decoder.decode()
          if (tail) {
            buffer += tail
            if (sseDataEventCount === 0) rawBody += tail
          }
          break
        }

        const decoded = decoder.decode(value, { stream: true })
        buffer += decoded
        if (sseDataEventCount === 0) {
          rawBody += decoded
        }

        // Process complete SSE blocks separated by blank lines (\n\n or \r\n\r\n)
        for (;;) {
          const match = /\r?\n\r?\n/.exec(buffer)
          if (!match) break

          const block = buffer.slice(0, match.index)
          buffer = buffer.slice(match.index + match[0].length)

          const dataStr = parseSseEventBlock(block)
          if (!dataStr || dataStr === '[DONE]') continue

          sseDataEventCount += 1
          try {
            const parsed = JSON.parse(dataStr) as GeminiGenerateContentResponse
            const { chunks, fatalError } = processPayload(parsed)
            if (fatalError) {
              yield { type: 'error', content: fatalError }
              return
            }
            for (const chunk of chunks) {
              yield chunk
            }
          } catch {
            // Ignore malformed SSE event payload
          }
        }
      }

      // Process any trailing SSE block remaining at EOF
      if (buffer.trim()) {
        const dataStr = parseSseEventBlock(buffer)
        if (dataStr && dataStr !== '[DONE]') {
          sseDataEventCount += 1
          try {
            const parsed = JSON.parse(dataStr) as GeminiGenerateContentResponse
            const { chunks, fatalError } = processPayload(parsed)
            if (fatalError) {
              yield { type: 'error', content: fatalError }
              return
            }
            for (const chunk of chunks) {
              yield chunk
            }
          } catch {
            // Ignore malformed trailing block
          }
        }
      }

      // Fallback for non-SSE proxies that return a single JSON object or JSON array
      if (sseDataEventCount === 0 && rawBody.trim()) {
        try {
          const fallback = JSON.parse(rawBody.trim()) as
            | GeminiGenerateContentResponse
            | GeminiGenerateContentResponse[]
          const items = Array.isArray(fallback) ? fallback : [fallback]
          for (const item of items) {
            const { chunks, fatalError } = processPayload(item)
            if (fatalError) {
              yield { type: 'error', content: fatalError }
              return
            }
            for (const chunk of chunks) {
              yield chunk
            }
          }
        } catch {
          // Not valid JSON fallback
        }
      }

      if (!emittedTextOrTool) {
        if (lastBlockReason) {
          yield { type: 'error', content: lastBlockReason }
          return
        }
        if (lastFinishReason && SAFETY_BLOCK_FINISH_REASONS.has(lastFinishReason)) {
          yield {
            type: 'error',
            content: `Response blocked by Gemini (${lastFinishReason})`,
          }
          return
        }
      }

      yield { type: 'done', content: '' }
    } catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || params.signal?.aborted)) {
        yield { type: 'done', content: '' }
        return
      }
      yield {
        type: 'error',
        content: error instanceof Error ? error.message : 'Unknown error occurred',
      }
    }
  }

  /**
   * Non-streaming chat completion
   */
  async chat(params: ChatParams): Promise<ChatCompletionResult> {
    const endpoint = this.buildModelEndpoint(params.model, 'generateContent')
    const body = this.buildRequestBody(params)

    const res = await this.fetchWithProxyIfNeeded(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: params.signal,
    })

    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res))
    }

    const data = (await res.json()) as GeminiGenerateContentResponse
    if (data.error?.message) {
      throw new Error(data.error.message)
    }

    const candidate = data.candidates?.[0]
    const parts = candidate?.content?.parts || []

    let content = ''
    let thinking = ''
    const toolCalls: ToolCall[] = []

    for (const part of parts) {
      if (part.functionCall) {
        const toolCall = this.createToolCallFromPart(part, toolCalls.length + 1)
        if (toolCall) {
          toolCalls.push(toolCall)
        }
        continue
      }

      if (typeof part.text === 'string' && part.text.length > 0) {
        if (part.thought === true) {
          thinking += part.text
        } else {
          content += part.text
        }
      }
    }

    let finishReason: ChatCompletionResult['finishReason'] = null
    if (toolCalls.length > 0) {
      finishReason = 'tool_calls'
    } else if (candidate?.finishReason === 'STOP') {
      finishReason = 'stop'
    } else if (candidate?.finishReason === 'MAX_TOKENS') {
      finishReason = 'length'
    } else if (
      candidate?.finishReason &&
      SAFETY_BLOCK_FINISH_REASONS.has(candidate.finishReason)
    ) {
      finishReason = 'content_filter'
    } else if (data.promptFeedback?.blockReason) {
      finishReason = 'content_filter'
    }

    const usage = data.usageMetadata
      ? {
          promptTokens: data.usageMetadata.promptTokenCount ?? 0,
          completionTokens: data.usageMetadata.candidatesTokenCount ?? 0,
          totalTokens:
            data.usageMetadata.totalTokenCount ??
            (data.usageMetadata.promptTokenCount ?? 0) +
              (data.usageMetadata.candidatesTokenCount ?? 0),
        }
      : undefined

    return {
      content,
      thinking: thinking || undefined,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      finishReason,
      usage,
    }
  }

  /**
   * Fetch available models from Gemini /models endpoint
   */
  async getModels(): Promise<ModelInfo[]> {
    const apiBase = this.getApiBase()
    const seen = new Map<string, ModelInfo>()
    let pageToken: string | undefined

    for (let page = 0; page < 5; page += 1) {
      const url = new URL(`${apiBase}/models`)
      url.searchParams.set('pageSize', '1000')
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken)
      }

      const res = await this.fetchWithProxyIfNeeded(url.toString(), {
        method: 'GET',
      })

      if (!res.ok) {
        throw new Error(await this.extractErrorMessage(res))
      }

      const payload = (await res.json()) as {
        models?: GeminiModelEntry[]
        data?: GeminiModelEntry[]
        nextPageToken?: string
      }

      const entries = Array.isArray(payload.models)
        ? payload.models
        : Array.isArray(payload.data)
          ? payload.data
          : []

      for (const entry of entries) {
        const methods = entry.supportedGenerationMethods
        if (Array.isArray(methods) && methods.length > 0 && !methods.includes('generateContent')) {
          continue
        }

        const rawId = (entry.name || entry.id || '').trim()
        if (!rawId) continue
        const id = rawId.replace(/^models\//i, '')
        if (!id || seen.has(id)) continue

        const displayName = (entry.displayName || entry.display_name || '').trim()
        seen.set(id, {
          id,
          name: displayName || id,
          providerId: this.providerId,
          ...(typeof entry.inputTokenLimit === 'number' && entry.inputTokenLimit > 0
            ? { contextLength: entry.inputTokenLimit }
            : {}),
          ...(typeof entry.outputTokenLimit === 'number' && entry.outputTokenLimit > 0
            ? { maxOutputTokens: entry.outputTokenLimit }
            : {}),
          supportsVision: this.supportsVision(id),
          isThinkingModel: this.supportsThinking(id),
        })
      }

      if (!payload.nextPageToken) break
      pageToken = payload.nextPageToken
    }

    return Array.from(seen.values()).sort((a, b) => a.id.localeCompare(b.id))
  }

  /**
   * Check if model is supported
   */
  supportsModel(modelId: string): boolean {
    const lower = modelId.trim().toLowerCase()
    return (
      lower.startsWith('gemini') ||
      lower.startsWith('models/gemini') ||
      lower.startsWith('gemma')
    )
  }

  /**
   * Check vision support
   */
  supportsVision(modelId: string): boolean {
    const lower = modelId.trim().replace(/^models\//i, '').toLowerCase()
    if (
      lower.startsWith('gemini-1.0-pro') ||
      lower === 'gemini-pro' ||
      lower.includes('embedding') ||
      lower.includes('aqa')
    ) {
      return false
    }
    return (
      lower.includes('gemini-1.5') ||
      lower.includes('gemini-2') ||
      lower.includes('gemini-3') ||
      lower.includes('gemini-4') ||
      lower.includes('gemma-3') ||
      lower.includes('vision')
    )
  }

  /**
   * Check thinking/reasoning support
   */
  supportsThinking(modelId: string): boolean {
    const lower = modelId.trim().replace(/^models\//i, '').toLowerCase()
    return (
      /(?:^|\/)gemini-2\.5/.test(lower) ||
      /(?:^|\/)gemini-[34](?:\.\d+)?/.test(lower) ||
      lower.includes('thinking')
    )
  }
}

/**
 * Singleton instance
 */
export const geminiProvider = new GeminiProvider()
