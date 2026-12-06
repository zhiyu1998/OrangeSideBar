import type { BaseLLMProvider } from '@/lib/llm/base'
import type { ChatMessage, ToolCall, ToolDefinition } from '@/lib/llm/types'
import type { McpToolSession } from '@/lib/mcp/manager'
import type { AgentStep } from '@/types/chat'
import type { OpenAIRequestMode, ReasoningEffort } from '@/types/provider'
import { AGENT_SYSTEM_PROMPT, MCP_SYSTEM_PROMPT_ADDENDUM } from './prompts'
import { AGENT_TOOLS, assessActionRisk, executeAgentTool } from './tools'
import type { AgentRunOptions, McpChatRunOptions, PageStateSnapshot } from './types'

const RETRYABLE_EMPTY_OUTPUT_PATTERN =
  /model output must contain either output text or tool calls|cannot both be empty|empty model output/i

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parseToolArguments(raw: string): Record<string, unknown> {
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

function buildConfirmationDetail(
  toolName: string,
  args: Record<string, unknown>,
  reason?: string,
  targetLabel?: string
): { title: string; detail: string } {
  if (reason === 'password_input') {
    return {
      title: targetLabel || 'Password field',
      detail: `type_text into [${String(args.index ?? '')}]`,
    }
  }
  return {
    title: targetLabel || toolName,
    detail: `click [${String(args.index ?? '')}]`,
  }
}

interface ToolLoopOptions {
  provider: BaseLLMProvider
  model: string
  messages: ChatMessage[]
  systemPrompt?: string
  tools: ToolDefinition[]
  temperature?: number
  topP?: number
  maxTokens?: number
  frequencyPenalty?: number
  presencePenalty?: number
  reasoningEffort?: ReasoningEffort
  openAIRequestMode?: OpenAIRequestMode
  maxSteps?: number
  signal: AbortSignal
  onThinkingDelta?: (delta: string) => void
  onTextDelta?: (delta: string) => void
  onStepStart?: (step: AgentStep) => void
  onStepUpdate?: (stepId: string, patch: Partial<AgentStep>) => void
  mcpSession?: McpToolSession
  executeNonMcpTool?: (
    toolCall: ToolCall,
    args: Record<string, unknown>,
    stepId: string
  ) => Promise<{ status: AgentStep['status']; summary: string; output: string }>
}

async function runToolConversationLoop(options: ToolLoopOptions): Promise<void> {
  const maxSteps =
    typeof options.maxSteps === 'number' && options.maxSteps > 0
      ? options.maxSteps
      : Number.POSITIVE_INFINITY
  const conversation: ChatMessage[] = [...options.messages]
  let stepCounter = 0
  let emptyRetries = 0
  const MAX_EMPTY_RETRIES = 2

  for (let turn = 0; turn < maxSteps; turn += 1) {
    if (options.signal.aborted) {
      break
    }

    let turnText = ''
    let turnThinking = ''
    const turnToolCalls: ToolCall[] = []
    let retryableError: string | null = null

    const stream = options.provider.chatStream({
      model: options.model,
      messages: conversation,
      systemPrompt: options.systemPrompt,
      temperature: options.temperature,
      topP: options.topP,
      maxTokens: options.maxTokens,
      frequencyPenalty: options.frequencyPenalty,
      presencePenalty: options.presencePenalty,
      reasoningEffort: emptyRetries > 0 ? 'none' : options.reasoningEffort,
      openAIRequestMode: options.openAIRequestMode,
      tools: options.tools,
      toolChoice: 'auto',
      signal: options.signal,
    })

    for await (const chunk of stream) {
      if (options.signal.aborted) {
        break
      }

      if (chunk.type === 'thinking' && chunk.content) {
        turnThinking += chunk.content
        options.onThinkingDelta?.(chunk.content)
      } else if (chunk.type === 'text' && chunk.content) {
        turnText += chunk.content
        options.onTextDelta?.(chunk.content)
      } else if (chunk.type === 'tool_call' && chunk.toolCall) {
        turnToolCalls.push(chunk.toolCall)
      } else if (chunk.type === 'error') {
        const message = chunk.content || 'Model stream error'
        if (RETRYABLE_EMPTY_OUTPUT_PATTERN.test(message) && emptyRetries < MAX_EMPTY_RETRIES) {
          retryableError = message
          break
        }
        throw new Error(message)
      }
    }

    if (options.signal.aborted) {
      break
    }

    if (retryableError) {
      emptyRetries += 1
      turn -= 1
      await sleep(400)
      continue
    }

    if (turnToolCalls.length === 0 && !turnText.trim()) {
      if (emptyRetries < MAX_EMPTY_RETRIES) {
        emptyRetries += 1
        if (turnThinking) {
          conversation.push({
            role: 'user',
            content:
              'Your previous turn returned no text or tool call. Please either call the next tool or provide a direct final answer to the user.',
          })
        }
        turn -= 1
        await sleep(300)
        continue
      }
      return
    }

    emptyRetries = 0

    if (turnToolCalls.length === 0) {
      return
    }

    conversation.push({
      role: 'assistant',
      content: turnText,
      toolCalls: turnToolCalls,
    })

    if (turnText && !turnText.endsWith('\n')) {
      options.onTextDelta?.('\n\n')
    }

    for (const toolCall of turnToolCalls) {
      if (options.signal.aborted) {
        break
      }

      stepCounter += 1
      const stepId = toolCall.id || `step_${stepCounter}_${Date.now()}`
      const args = parseToolArguments(toolCall.arguments)
      const mcpMeta = options.mcpSession?.getToolMeta(toolCall.name)

      const step: AgentStep = {
        id: stepId,
        toolName: toolCall.name,
        kind: mcpMeta ? 'mcp' : 'browser',
        ...(mcpMeta
          ? {
              serverName: mcpMeta.server.name,
              displayToolName: mcpMeta.toolName,
            }
          : {}),
        args,
        status: 'running',
        startedAt: Date.now(),
      }
      options.onStepStart?.(step)

      let outcome: { status: AgentStep['status']; summary: string; output: string }
      if (mcpMeta && options.mcpSession) {
        const mcpResult = await options.mcpSession.executeTool(toolCall.name, args, options.signal)
        outcome = {
          status: mcpResult.ok ? 'success' : 'error',
          summary: mcpResult.summary,
          output: mcpResult.text,
        }
      } else if (options.executeNonMcpTool) {
        outcome = await options.executeNonMcpTool(toolCall, args, stepId)
      } else {
        outcome = {
          status: 'error',
          summary: `Unknown tool: ${toolCall.name}`,
          output: `Error: Unknown tool "${toolCall.name}".`,
        }
      }

      if (options.signal.aborted) {
        break
      }

      options.onStepUpdate?.(stepId, {
        status: outcome.status,
        summary: outcome.summary,
        output: outcome.output.slice(0, 1200),
        finishedAt: Date.now(),
      })

      conversation.push({
        role: 'tool',
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        content: outcome.output,
      })
    }
  }

  // If an explicit finite maxSteps was reached without abort, run a final tool-free summary turn
  if (!options.signal.aborted && Number.isFinite(maxSteps)) {
    conversation.push({
      role: 'user',
      content:
        'You have reached the configured step limit. Do not call any more tools. Summarize what has been completed and observed so far in the same language as the user.',
    })

    const finalStream = options.provider.chatStream({
      model: options.model,
      messages: conversation,
      systemPrompt: options.systemPrompt,
      temperature: options.temperature,
      topP: options.topP,
      maxTokens: options.maxTokens,
      frequencyPenalty: options.frequencyPenalty,
      presencePenalty: options.presencePenalty,
      reasoningEffort: options.reasoningEffort,
      openAIRequestMode: options.openAIRequestMode,
      signal: options.signal,
    })

    for await (const chunk of finalStream) {
      if (options.signal.aborted) break
      if (chunk.type === 'thinking' && chunk.content) {
        options.onThinkingDelta?.(chunk.content)
      } else if (chunk.type === 'text' && chunk.content) {
        options.onTextDelta?.(chunk.content)
      } else if (chunk.type === 'error') {
        throw new Error(chunk.content || 'Model stream error')
      }
    }
  }
}

export async function runBrowserAgent(options: AgentRunOptions): Promise<void> {
  const mcpTools = options.mcpSession?.tools ?? []
  const promptParts = [AGENT_SYSTEM_PROMPT]
  if (mcpTools.length > 0) {
    promptParts.push(MCP_SYSTEM_PROMPT_ADDENDUM)
  }
  if (options.systemPrompt) {
    promptParts.push(`Additional user preferences:\n${options.systemPrompt}`)
  }
  const systemPrompt = promptParts.join('\n\n')
  const allTools = [...AGENT_TOOLS, ...mcpTools]

  let activeTabId = options.tabId
  let lastSnapshot: PageStateSnapshot | null = null

  await options.driver.attach?.(activeTabId)

  try {
    await runToolConversationLoop({
      provider: options.provider,
      model: options.model,
      messages: options.messages,
      systemPrompt,
      tools: allTools,
      temperature: options.temperature,
      topP: options.topP,
      maxTokens: options.maxTokens,
      frequencyPenalty: options.frequencyPenalty,
      presencePenalty: options.presencePenalty,
      reasoningEffort: options.reasoningEffort,
      openAIRequestMode: options.openAIRequestMode,
      maxSteps: options.maxSteps,
      signal: options.signal,
      onThinkingDelta: options.onThinkingDelta,
      onTextDelta: options.onTextDelta,
      onStepStart: options.onStepStart,
      onStepUpdate: options.onStepUpdate,
      mcpSession: options.mcpSession,
      executeNonMcpTool: async (toolCall, args, stepId) => {
        const risk = assessActionRisk(toolCall.name, args, lastSnapshot)
        if (risk.requiresConfirmation && options.onConfirmAction) {
          const confirmMeta = buildConfirmationDetail(
            toolCall.name,
            args,
            risk.reason,
            risk.targetLabel
          )
          options.onStepUpdate?.(stepId, {
            status: 'awaiting_confirmation',
            summary: confirmMeta.title,
          })

          const approved = await options.onConfirmAction({
            sessionId: options.sessionId,
            stepId,
            toolName: toolCall.name,
            title: confirmMeta.title,
            detail: confirmMeta.detail,
            args,
          })

          if (options.signal.aborted) {
            return {
              status: 'rejected',
              summary: confirmMeta.title,
              output: 'Aborted',
            }
          }

          if (!approved) {
            const rejectedMsg = `User rejected executing ${toolCall.name} on "${confirmMeta.title}".`
            return {
              status: 'rejected',
              summary: confirmMeta.title,
              output: rejectedMsg,
            }
          }

          options.onStepUpdate?.(stepId, { status: 'running' })
        }

        const result = await executeAgentTool(options.driver, activeTabId, toolCall.name, args)
        if (result.snapshot) {
          lastSnapshot = result.snapshot
        }

        let toolContent = result.text
        let stepStatus: AgentStep['status'] = result.ok ? 'success' : 'error'
        let stepSummary = result.summary

        if (result.newTabId !== undefined && result.newTabId !== activeTabId) {
          await options.driver.detach?.(activeTabId)
          activeTabId = result.newTabId
          lastSnapshot = null
          options.onTabChanged?.(activeTabId)

          try {
            await options.driver.attach?.(activeTabId)
          } catch (attachErr) {
            const attachMessage = attachErr instanceof Error ? attachErr.message : String(attachErr)
            stepStatus = 'error'
            stepSummary = attachMessage
            toolContent = `${toolContent}\nError attaching to newly opened tab: ${attachMessage}`
          }
        }

        return {
          status: stepStatus,
          summary: stepSummary,
          output: toolContent,
        }
      },
    })
  } finally {
    await options.driver.detach?.(activeTabId)
  }
}

export async function runMcpToolChat(options: McpChatRunOptions): Promise<void> {
  const systemPrompt = options.systemPrompt
    ? `${options.systemPrompt}\n\n${MCP_SYSTEM_PROMPT_ADDENDUM}`
    : MCP_SYSTEM_PROMPT_ADDENDUM

  await runToolConversationLoop({
    provider: options.provider,
    model: options.model,
    messages: options.messages,
    systemPrompt,
    tools: options.mcpSession.tools,
    temperature: options.temperature,
    topP: options.topP,
    maxTokens: options.maxTokens,
    frequencyPenalty: options.frequencyPenalty,
    presencePenalty: options.presencePenalty,
    reasoningEffort: options.reasoningEffort,
    openAIRequestMode: options.openAIRequestMode,
    maxSteps: options.maxSteps,
    signal: options.signal,
    onThinkingDelta: options.onThinkingDelta,
    onTextDelta: options.onTextDelta,
    onStepStart: options.onStepStart,
    onStepUpdate: options.onStepUpdate,
    mcpSession: options.mcpSession,
  })
}
