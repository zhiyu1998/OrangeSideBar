import type { BaseLLMProvider } from '@/lib/llm/base'
import type { ChatMessage } from '@/lib/llm/types'
import type { McpToolSession } from '@/lib/mcp/manager'
import type { OpenAIRequestMode, ReasoningEffort } from '@/types/provider'
import type { AgentStep } from '@/types/chat'

export type BrowserDriverKind = 'scripting' | 'cdp'

export interface InteractiveElement {
  index: number
  tag: string
  role?: string
  type?: string
  text: string
  ariaLabel?: string
  placeholder?: string
  href?: string
  value?: string
  checked?: boolean
  disabled?: boolean
  inViewport: boolean
  options?: string[]
}

export interface PageStateSnapshot {
  url: string
  title: string
  scrollY: number
  scrollHeight: number
  viewportHeight: number
  elements: InteractiveElement[]
  textExcerpt: string
}

export interface ActionResult {
  ok: boolean
  message: string
  url?: string
  title?: string
  newTabId?: number
  data?: Record<string, unknown>
}

export type ScrollDirection = 'up' | 'down' | 'top' | 'bottom'
export type NavigateAction = 'back' | 'forward' | 'reload'

export interface BrowserDriver {
  readonly kind: BrowserDriverKind

  attach?(tabId: number): Promise<void>
  detach?(tabId: number): Promise<void>

  getPageState(
    tabId: number,
    options?: { maxElements?: number; maxTextChars?: number }
  ): Promise<PageStateSnapshot>

  click(tabId: number, index: number): Promise<ActionResult>

  typeText(
    tabId: number,
    index: number,
    text: string,
    options?: { clear?: boolean; pressEnter?: boolean }
  ): Promise<ActionResult>

  pressKey(tabId: number, key: string, index?: number): Promise<ActionResult>

  scroll(tabId: number, direction: ScrollDirection, amount?: number): Promise<ActionResult>

  selectOption(tabId: number, index: number, valueOrLabel: string): Promise<ActionResult>

  navigate(
    tabId: number,
    options: { url?: string; action?: NavigateAction }
  ): Promise<ActionResult>

  extractText(
    tabId: number,
    options?: { index?: number; maxChars?: number }
  ): Promise<ActionResult>

  wait(tabId: number, ms: number): Promise<ActionResult>
}

export interface AgentConfirmRequest {
  sessionId: string
  stepId: string
  toolName: string
  title: string
  detail: string
  args: Record<string, unknown>
}

export interface AgentRunOptions {
  provider: BaseLLMProvider
  driver: BrowserDriver
  tabId: number
  sessionId: string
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
  maxSteps?: number
  mcpSession?: McpToolSession
  signal: AbortSignal
  onThinkingDelta?: (delta: string) => void
  onTextDelta?: (delta: string) => void
  onStepStart?: (step: AgentStep) => void
  onStepUpdate?: (stepId: string, patch: Partial<AgentStep>) => void
  onConfirmAction?: (request: AgentConfirmRequest) => Promise<boolean>
  onTabChanged?: (newTabId: number) => void
}

export interface McpChatRunOptions {
  provider: BaseLLMProvider
  sessionId: string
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
  maxSteps?: number
  mcpSession: McpToolSession
  signal: AbortSignal
  onThinkingDelta?: (delta: string) => void
  onTextDelta?: (delta: string) => void
  onStepStart?: (step: AgentStep) => void
  onStepUpdate?: (stepId: string, patch: Partial<AgentStep>) => void
}
