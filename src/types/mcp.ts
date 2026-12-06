/**
 * Model Context Protocol (MCP) Types
 * Supports Streamable HTTP ('http') and Legacy HTTP+SSE ('sse') transports.
 */

export type McpTransport = 'http' | 'sse'

export interface McpServerConfig {
  id: string
  name: string
  description?: string
  transport: McpTransport
  url: string
  headers?: Record<string, string>
  toolTimeoutSec?: number
  enabled: boolean
  disabledTools?: string[]
  createdAt: number
  updatedAt: number
}

export interface McpServerDraft {
  name: string
  description?: string
  transport: McpTransport
  url: string
  headers?: Record<string, string>
  toolTimeoutSec?: number
}

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface McpTestResult {
  ok: boolean
  serverName?: string
  serverVersion?: string
  protocolVersion?: string
  tools: McpToolInfo[]
  error?: string
  testedAt: number
}
