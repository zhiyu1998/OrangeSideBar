import type { ChatMessage, ToolCall } from '@/lib/llm/types'
import type { AgentStep } from '@/types/chat'
import { AGENT_SYSTEM_PROMPT } from './prompts'
import { AGENT_TOOLS, assessActionRisk, executeAgentTool } from './tools'
import type { AgentRunOptions, PageStateSnapshot } from './types'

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

export async function runBrowserAgent(options: AgentRunOptions): Promise<void> {
  const maxSteps =
    typeof options.maxSteps === 'number' && options.maxSteps > 0
      ? options.maxSteps
      : Number.POSITIVE_INFINITY
  const systemPrompt = options.systemPrompt
    ? `${AGENT_SYSTEM_PROMPT}\n\nAdditional user preferences:\n${options.systemPrompt}`
    : AGENT_SYSTEM_PROMPT

  const conversation: ChatMessage[] = [...options.messages]
  let activeTabId = options.tabId
  let lastSnapshot: PageStateSnapshot | null = null
  let stepCounter = 0

  await options.driver.attach?.(activeTabId)

  try {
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
        systemPrompt,
        temperature: options.temperature,
        topP: options.topP,
        maxTokens: options.maxTokens,
        frequencyPenalty: options.frequencyPenalty,
        presencePenalty: options.presencePenalty,
        reasoningEffort: emptyRetries > 0 ? 'none' : options.reasoningEffort,
        openAIRequestMode: options.openAIRequestMode,
        tools: AGENT_TOOLS,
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

      // If model produced neither visible text nor tool calls (e.g., empty or thinking-only turn), retry once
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

      // Append assistant message with tool calls so the next turn has full tool context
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
        const step: AgentStep = {
          id: stepId,
          toolName: toolCall.name,
          args,
          status: 'running',
          startedAt: Date.now(),
        }
        options.onStepStart?.(step)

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
            break
          }

          if (!approved) {
            const rejectedMsg = `User rejected executing ${toolCall.name} on "${confirmMeta.title}".`
            options.onStepUpdate?.(stepId, {
              status: 'rejected',
              summary: confirmMeta.title,
              output: rejectedMsg,
              finishedAt: Date.now(),
            })
            conversation.push({
              role: 'tool',
              toolCallId: toolCall.id,
              toolName: toolCall.name,
              content: rejectedMsg,
            })
            continue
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

        options.onStepUpdate?.(stepId, {
          status: stepStatus,
          summary: stepSummary,
          output: toolContent.slice(0, 1200),
          finishedAt: Date.now(),
        })

        conversation.push({
          role: 'tool',
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          content: toolContent,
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
        systemPrompt,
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
  } finally {
    await options.driver.detach?.(activeTabId)
  }
}
