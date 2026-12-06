/**
 * Chat and Message Types
 */

export interface AgentStep {
  id: string
  toolName: string
  kind?: 'browser' | 'mcp'
  serverName?: string
  displayToolName?: string
  args: Record<string, unknown>
  status: 'running' | 'awaiting_confirmation' | 'success' | 'error' | 'rejected'
  summary?: string
  output?: string
  startedAt: number
  finishedAt?: number
}

export interface ChatAttachment {
  id: string
  name: string
  mimeType: string
  size: number
  content: string
  truncated?: boolean
}

export interface Message {
  id: string
  role: 'system' | 'user' | 'assistant'
  content: string // UI display content (may be placeholder for extracted content)
  llmContent?: string // Optional full content for LLM API (if different from display)
  images?: string[] // Base64 encoded images
  attachments?: ChatAttachment[] // Text/document attachments
  thinking?: string // Reasoning content for thinking models
  thinkingStartedAt?: number
  thinkingFinishedAt?: number
  agentSteps?: AgentStep[]
  timestamp: number
  error?: string
}

export interface ChatSession {
  id: string
  title: string
  modelId: string
  modelProviderId?: string | null
  messages: Message[]
  createdAt: number
  updatedAt: number
}

export type LayoutMode = 'single' | 'dual'

export interface DualColumnState {
  leftSessionId: string | null
  rightSessionId: string | null
  leftModelId: string
  rightModelId: string
}
