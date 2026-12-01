/**
 * Anthropic Provider Implementation
 * Supports Claude models via Anthropic API
 */

import Anthropic from '@anthropic-ai/sdk'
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
import type { ProviderId } from '@/types/provider'
import type { ReasoningEffort } from '@/types/provider'

type ProxyMsg =
  | { type: 'status'; status: number; statusText: string; headers: Record<string, string> }
  | { type: 'chunk'; data: string }
  | { type: 'done' }
  | { type: 'error'; message: string }

/**
 * Route fetch through the background service worker to avoid browser-injected
 * Sec-Fetch-* headers that cause third-party providers to return 403.
 */
function backgroundProxyFetch(url: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'llm-proxy' })
    const enc = new TextEncoder()
    let streamController: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({ start: (c) => { streamController = c } })
    let resolved = false

    // Handle abort: disconnect port (background will clean up)
    init?.signal?.addEventListener('abort', () => port.disconnect())

    port.onDisconnect.addListener(() => {
      if (!resolved) reject(new Error('Background proxy disconnected'))
      else streamController?.close()
    })

    port.onMessage.addListener((msg: ProxyMsg) => {
      if (msg.type === 'status') {
        resolve(new Response(stream, { status: msg.status, statusText: msg.statusText, headers: msg.headers }))
        resolved = true
      } else if (msg.type === 'chunk') {
        streamController.enqueue(enc.encode(msg.data))
      } else if (msg.type === 'done') {
        streamController.close()
        port.disconnect()
      } else if (msg.type === 'error') {
        if (!resolved) reject(new Error(msg.message))
        else streamController.error(new Error(msg.message))
        port.disconnect()
      }
    })

    const headers: Record<string, string> = {}
    new Headers((init?.headers as HeadersInit) ?? {}).forEach((v, k) => {
      // Strip headers that cause third-party providers to return 403
      if (k === 'anthropic-dangerous-direct-browser-access' || k.startsWith('x-stainless-')) return
      headers[k] = v
    })
    // Exclude non-serializable fields (signal, etc.) before posting to background
    const { signal: _s, ...serializableInit } = init ?? {}
    port.postMessage({ url: url.toString(), options: { ...serializableInit, headers } })
  })
}

// Models that support vision
const VISION_MODELS = [
  'claude-3-5-sonnet',
  'claude-3-5-haiku',
  'claude-3-opus',
  'claude-3-sonnet',
  'claude-3-haiku',
  'claude-sonnet-4',
  'claude-opus-4',
]

const ANTHROPIC_REASONING_BUDGETS: Record<Exclude<ReasoningEffort, 'auto' | 'none'>, number> = {
  minimal: 1024,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
}

export class AnthropicProvider extends BaseLLMProvider {
  readonly providerId: ProviderId = 'anthropic'
  readonly providerName = 'Anthropic'

  private client: Anthropic | null = null

  /**
   * Get or create Anthropic client
   */
  private getClient(): Anthropic {
    this.ensureConfigured()

    if (!this.client) {
      const apiKey = this.config!.apiKey.trim()
      const baseUrl = this.config!.baseUrl
      const isOfficialApi = !baseUrl || baseUrl.includes('api.anthropic.com')

      this.client = new Anthropic({
        apiKey,
        baseURL: baseUrl,
        dangerouslyAllowBrowser: true,
        // Third-party providers return 403 for browser fetch due to Sec-Fetch-* headers (injected
        // by browser, cannot be removed). Route through background service worker instead,
        // which makes plain fetch calls without those headers.
        ...(isOfficialApi ? {} : { fetch: backgroundProxyFetch }),
      })
    }

    return this.client
  }

  /**
   * Reset client when configuration changes
   */
  configure(config: { apiKey: string; baseUrl: string }): void {
    super.configure(config)
    this.client = null
  }

  private toModelInfo(model: {
    id: string
    display_name?: string
  }): ModelInfo {
    return {
      id: model.id,
      name: model.display_name || model.id,
      providerId: this.providerId,
      supportsVision: this.supportsVision(model.id),
      isThinkingModel: this.supportsThinking(model.id),
    }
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

  private convertToolsToAnthropic(tools?: ToolDefinition[]): Anthropic.Tool[] | undefined {
    if (!tools || tools.length === 0) return undefined
    return tools.map((tool) => {
      const schema = tool.parameters || {}
      return {
        name: tool.name,
        description: tool.description,
        input_schema: {
          type: 'object' as const,
          ...schema,
        },
      }
    })
  }

  private convertToolChoiceToAnthropic(
    toolChoice: ChatParams['toolChoice'],
    hasTools: boolean
  ): Anthropic.ToolChoice | undefined {
    if (!hasTools || !toolChoice) return undefined
    if (toolChoice === 'none') return { type: 'none' }
    if (toolChoice === 'required') return { type: 'any' }
    return { type: 'auto' }
  }

  /**
   * Convert our message format to Anthropic format
   */
  private convertMessages(
    messages: ChatMessage[]
  ): Anthropic.MessageParam[] {
    const result: Anthropic.MessageParam[] = []
    let pendingToolResults: Anthropic.ToolResultBlockParam[] = []

    const flushToolResults = () => {
      if (pendingToolResults.length === 0) return
      result.push({
        role: 'user',
        content: pendingToolResults,
      })
      pendingToolResults = []
    }

    for (const msg of messages) {
      // Skip system messages - they're handled separately in Anthropic API
      if (msg.role === 'system') continue

      if (msg.role === 'tool') {
        pendingToolResults.push({
          type: 'tool_result',
          tool_use_id: msg.toolCallId || '',
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
        })
        continue
      }

      flushToolResults()

      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        const blocks: Anthropic.ContentBlockParam[] = []
        const text = typeof msg.content === 'string'
          ? msg.content
          : msg.content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('\n')

        if (text) {
          blocks.push({ type: 'text', text })
        }

        for (const tc of msg.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: this.safeParseJsonObject(tc.arguments),
          })
        }

        result.push({
          role: 'assistant',
          content: blocks,
        })
        continue
      }

      if (typeof msg.content === 'string') {
        if (msg.role === 'assistant' && !msg.content.trim()) {
          continue
        }
        result.push({
          role: msg.role as 'user' | 'assistant',
          content: msg.content,
        })
      } else {
        // Multimodal content
        const parts: Anthropic.ContentBlockParam[] = msg.content.map((part: ContentPart) => {
          if (part.type === 'text') {
            return { type: 'text' as const, text: part.text }
          } else {
            return {
              type: 'image' as const,
              source: {
                type: 'base64' as const,
                media_type: part.source.media_type,
                data: part.source.data,
              },
            }
          }
        })
        result.push({
          role: msg.role as 'user' | 'assistant',
          content: parts,
        })
      }
    }

    flushToolResults()

    return result
  }

  /**
   * Extract system prompt from messages
   */
  private extractSystemPrompt(messages: ChatMessage[], systemPrompt?: string): string | undefined {
    if (systemPrompt) return systemPrompt

    const systemMsg = messages.find((m) => m.role === 'system')
    if (systemMsg && typeof systemMsg.content === 'string') {
      return systemMsg.content
    }

    return undefined
  }

  private getThinkingConfig(
    _modelId: string,
    effort: ReasoningEffort | undefined,
    maxTokens: number | undefined
  ): Anthropic.ThinkingConfigParam | undefined {
    if (!effort || effort === 'auto' || effort === 'none') {
      return undefined
    }

    const requestedBudget = ANTHROPIC_REASONING_BUDGETS[effort]
    const maxBudget = Math.max(1024, (maxTokens || 4096) - 1)
    const budgetTokens = Math.min(requestedBudget, maxBudget)

    if (budgetTokens < 1024) {
      return undefined
    }

    return {
      type: 'enabled',
      budget_tokens: budgetTokens,
    }
  }

  /**
   * Streaming chat completion
   */
  async *chatStream(params: ChatParams): AsyncGenerator<StreamChunk, void, unknown> {
    const client = this.getClient()
    const messages = this.convertMessages(params.messages)
    const systemPrompt = this.extractSystemPrompt(params.messages, params.systemPrompt)
    const tools = this.convertToolsToAnthropic(params.tools)
    const toolChoice = this.convertToolChoiceToAnthropic(params.toolChoice, !!tools)
    // Skip extended thinking when tools are attached so multi-turn tool_result never fails on missing thinking signatures
    const thinking = tools
      ? undefined
      : this.getThinkingConfig(params.model, params.reasoningEffort, params.maxTokens)

    try {
      const stream = client.messages.stream({
        model: params.model,
        messages,
        system: systemPrompt,
        max_tokens: params.maxTokens || 4096,
        temperature: params.temperature,
        top_p: params.topP,
        thinking,
        ...(tools ? { tools } : {}),
        ...(toolChoice ? { tool_choice: toolChoice } : {}),
      }, {
        signal: params.signal,
      })

      const activeToolBlocks = new Map<number, { id: string; name: string; json: string }>()

      for await (const event of stream) {
        if (event.type === 'content_block_start') {
          const block = event.content_block

          if (block.type === 'thinking' && block.thinking) {
            yield { type: 'thinking', content: block.thinking }
          } else if (block.type === 'tool_use') {
            activeToolBlocks.set(event.index, {
              id: block.id,
              name: block.name,
              json: '',
            })
          }
        } else if (event.type === 'content_block_delta') {
          const delta = event.delta

          if (delta.type === 'text_delta' && delta.text) {
            yield { type: 'text', content: delta.text }
          } else if (delta.type === 'thinking_delta' && delta.thinking) {
            yield { type: 'thinking', content: delta.thinking }
          } else if (delta.type === 'input_json_delta') {
            const pending = activeToolBlocks.get(event.index)
            if (pending) {
              pending.json += delta.partial_json
            }
          }
        } else if (event.type === 'content_block_stop') {
          const finished = activeToolBlocks.get(event.index)
          if (finished) {
            activeToolBlocks.delete(event.index)
            yield {
              type: 'tool_call',
              content: '',
              toolCall: {
                id: finished.id,
                name: finished.name,
                arguments: finished.json.trim() || '{}',
              },
            }
          }
        } else if (event.type === 'message_stop') {
          for (const [, pending] of activeToolBlocks) {
            yield {
              type: 'tool_call',
              content: '',
              toolCall: {
                id: pending.id,
                name: pending.name,
                arguments: pending.json.trim() || '{}',
              },
            }
          }
          activeToolBlocks.clear()
          yield { type: 'done', content: '' }
        }
      }
    } catch (error) {
      if (error instanceof Error) {
        if (error.name === 'AbortError') {
          yield { type: 'done', content: '' }
          return
        }
        yield { type: 'error', content: error.message }
      } else {
        yield { type: 'error', content: 'Unknown error occurred' }
      }
    }
  }

  /**
   * Non-streaming chat completion
   */
  async chat(params: ChatParams): Promise<ChatCompletionResult> {
    const client = this.getClient()
    const messages = this.convertMessages(params.messages)
    const systemPrompt = this.extractSystemPrompt(params.messages, params.systemPrompt)
    const tools = this.convertToolsToAnthropic(params.tools)
    const toolChoice = this.convertToolChoiceToAnthropic(params.toolChoice, !!tools)
    const thinking = tools
      ? undefined
      : this.getThinkingConfig(params.model, params.reasoningEffort, params.maxTokens)

    const response = await client.messages.create({
      model: params.model,
      messages,
      system: systemPrompt,
      max_tokens: params.maxTokens || 4096,
      temperature: params.temperature,
      top_p: params.topP,
      thinking,
      ...(tools ? { tools } : {}),
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
    }, {
      signal: params.signal,
    })

    // Extract text, thinking, and tool_use content
    let content = ''
    let thinkingText = ''
    const toolCalls: ToolCall[] = []

    for (const block of response.content) {
      if (block.type === 'text') {
        content += block.text
      } else if (block.type === 'thinking' && 'thinking' in block) {
        thinkingText += (block as { type: 'thinking'; thinking: string }).thinking
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        })
      }
    }

    return {
      content,
      thinking: thinkingText || undefined,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      finishReason: response.stop_reason === 'tool_use'
        ? 'tool_calls'
        : (response.stop_reason as 'stop' | 'length' | null),
      usage: {
        promptTokens: response.usage.input_tokens,
        completionTokens: response.usage.output_tokens,
        totalTokens: response.usage.input_tokens + response.usage.output_tokens,
      },
    }
  }

  /**
   * Fetch available models
   */
  async getModels(): Promise<ModelInfo[]> {
    const client = this.getClient()

    try {
      const page = await client.models.list()
      const models = page.data.map((model) => this.toModelInfo(model))

      if (models.length > 0) {
        return models
      }
    } catch (error) {
      console.warn('[AnthropicProvider] Failed to fetch models from /v1/models:', error)
    }

    return []
  }

  /**
   * Check if model is supported
   */
  supportsModel(modelId: string): boolean {
    return modelId.toLowerCase().startsWith('claude')
  }

  /**
   * Check vision support
   */
  supportsVision(modelId: string): boolean {
    return VISION_MODELS.some((m) => modelId.includes(m))
  }

  /**
   * Check thinking/reasoning support
   */
  supportsThinking(_modelId: string): boolean {
    return true
  }
}

/**
 * Singleton instance
 */
export const anthropicProvider = new AnthropicProvider()
