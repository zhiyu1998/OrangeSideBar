/**
 * LLM Types
 */

import type { ProviderId } from '@/types/provider'
import type { ReasoningEffort } from '@/types/provider'
import type { OpenAIRequestMode } from '@/types/provider'

/**
 * Message role types
 */
export type MessageRole = 'system' | 'user' | 'assistant' | 'tool'

/**
 * Tool definition for LLM function calling
 */
export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/**
 * Tool call requested by the model
 */
export interface ToolCall {
  id: string
  name: string
  arguments: string
  thoughtSignature?: string
}

/**
 * Content part for multimodal messages
 */
export interface TextContent {
  type: 'text'
  text: string
}

export interface ImageContent {
  type: 'image'
  source: {
    type: 'base64'
    media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
    data: string
  }
}

export type ContentPart = TextContent | ImageContent

/**
 * Chat message structure
 */
export interface ChatMessage {
  role: MessageRole
  content: string | ContentPart[]
  toolCalls?: ToolCall[]
  toolCallId?: string
  toolName?: string
}

/**
 * Chat request parameters
 */
export interface ChatParams {
  model: string
  messages: ChatMessage[]
  systemPrompt?: string
  temperature?: number
  topP?: number
  maxTokens?: number
  frequencyPenalty?: number
  presencePenalty?: number
  reasoningEffort?: ReasoningEffort
  openAIRequestMode?: OpenAIRequestMode
  tools?: ToolDefinition[]
  toolChoice?: 'auto' | 'none' | 'required'
  stream?: boolean
  signal?: AbortSignal
}

/**
 * Streaming chunk types
 */
export interface StreamChunk {
  type: 'text' | 'thinking' | 'tool_call' | 'error' | 'done'
  content: string
  toolCall?: ToolCall
}

/**
 * Model information
 */
export interface ModelInfo {
  id: string
  name: string
  providerId: ProviderId
  contextLength?: number
  maxOutputTokens?: number
  isThinkingModel?: boolean
  supportsVision?: boolean
}

/**
 * Provider configuration for LLM calls
 */
export interface LLMProviderConfig {
  apiKey: string
  baseUrl: string
}

/**
 * Chat completion result (non-streaming)
 */
export interface ChatCompletionResult {
  content: string
  thinking?: string
  toolCalls?: ToolCall[]
  finishReason: 'stop' | 'length' | 'content_filter' | 'tool_calls' | null
  usage?: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
  }
}
