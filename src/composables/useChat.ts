/**
 * useChat Composable
 * Provides chat functionality with LLM providers
 */

import { ref, computed } from 'vue'
import { llmFactory } from '@/lib/llm/factory'
import type { ChatMessage, ContentPart, StreamChunk, ToolDefinition } from '@/lib/llm/types'
import { ensureModelsDevCatalog } from '@/lib/llm/modelsDevCatalog'
import {
  computeEffectiveMaxTokens,
  estimateInputTokens,
  getRuntimeOutputCap,
  parseMaxTokensLimitFromError,
  recordRuntimeOutputCap,
  resolveModelLimits,
} from '@/lib/llm/modelLimits'
import { useChatStore } from '@/stores/chat'
import { useSettingsStore } from '@/stores/settings'
import { getSystemPrompt } from '@/constants/prompts'
import { createBrowserDriver } from '@/lib/agent/drivers'
import { runBrowserAgent, runMcpToolChat } from '@/lib/agent/runner'
import type { AgentConfirmRequest, BrowserDriverKind } from '@/lib/agent/types'
import { createMcpToolSession, type McpToolSession } from '@/lib/mcp'
import { t } from '@/locales'
import type { ProviderId } from '@/types/provider'
import type { AgentStep, ChatAttachment } from '@/types/chat'
import { formatAttachmentsForLlm } from '@/lib/attachments'

export interface UseChatOptions {
  modelId?: string
  sessionId?: string
  onSessionActivated?: (sessionId: string) => void
}

export function useChat(options: UseChatOptions = {}) {
  const chatStore = useChatStore()
  const settingsStore = useSettingsStore()

  // Local state
  const error = ref<string | null>(null)
  // Computed
  const modelId = computed(() => options.modelId || settingsStore.defaultModel)
  const modelProviderId = computed(() => settingsStore.defaultModelProviderId)
  const isStreaming = computed(() => chatStore.isStreaming)
  const isLoading = isStreaming
  const messages = computed(() => chatStore.currentMessages)

  /**
   * Configure provider with current settings
   */
  function configureProvider(providerId: ProviderId) {
    const config = settingsStore.getProviderConfig(providerId)
    if (config && config.apiKey) {
      llmFactory.configureProvider(providerId, {
        apiKey: settingsStore.getApiKey(providerId),
        baseUrl: config.baseUrl,
      }, settingsStore.getProviderApiSpec(providerId))
    }
  }

  /**
   * Resolve provider for a model ID.
   * Prefer the provider captured in the cached model list (supports OpenAI-compatible 3rd-party models
   * whose IDs don't match our prefix mapping), then fallback to prefix-based detection.
   */
  function resolveProviderForModel(model: string, preferredProviderId?: ProviderId | null) {
    if (preferredProviderId) {
      const config = settingsStore.getProviderConfig(preferredProviderId)
      const providerStillExists = String(preferredProviderId).startsWith('custom_')
        ? settingsStore.customProviders.some((provider) => provider.id === preferredProviderId)
        : true

      if (!providerStillExists) {
        preferredProviderId = null
      } else if (!config.enabled) {
        return null
      }

      if (preferredProviderId) {
        configureProvider(preferredProviderId)
        const preferredProvider = llmFactory.getProvider(preferredProviderId)
        if (preferredProvider) {
          return preferredProvider
        }
      }
    }

    // Find provider from cached model lists (including disabled providers)
    for (const [providerId, models] of Object.entries(settingsStore.cachedModels) as Array<
      [ProviderId, { id: string }[]]
    >) {
      if (!models?.some((m) => m.id === model)) continue

      const config = settingsStore.getProviderConfig(providerId)
      if (!config.enabled) {
        return null
      }

      configureProvider(providerId)
      return llmFactory.getProvider(providerId) ?? llmFactory.getProviderForModel(model)
    }

    const detected = llmFactory.getProviderForModel(model)
    if (detected) {
      const config = settingsStore.getProviderConfig(detected.providerId)
      if (!config.enabled) {
        return null
      }
      configureProvider(detected.providerId)
    }
    return detected
  }

  function getDisabledProviderForModel(model: string, preferredProviderId?: ProviderId | null): ProviderId | null {
    if (
      preferredProviderId &&
      !String(preferredProviderId).startsWith('custom_')
      && !settingsStore.getProviderConfig(preferredProviderId).enabled
    ) {
      return preferredProviderId
    }

    if (
      preferredProviderId &&
      String(preferredProviderId).startsWith('custom_') &&
      settingsStore.customProviders.some((provider) => provider.id === preferredProviderId) &&
      !settingsStore.getProviderConfig(preferredProviderId).enabled
    ) {
      return preferredProviderId
    }

    for (const [providerId, models] of Object.entries(settingsStore.cachedModels) as Array<
      [ProviderId, { id: string }[]]
    >) {
      if (!models?.some((m) => m.id === model)) continue
      if (!settingsStore.getProviderConfig(providerId).enabled) return providerId
    }

    const detected = llmFactory.getProviderForModel(model)
    if (detected && !settingsStore.getProviderConfig(detected.providerId).enabled) {
      return detected.providerId
    }

    return null
  }

  function parseImageDataUrl(
    dataUrl: string
  ): { mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'; data: string } | null {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl)
    if (!match) return null
    const rawMediaType = match[1].toLowerCase()
    const data = match[2]

    const mediaType = rawMediaType === 'image/jpg' ? 'image/jpeg' : rawMediaType
    if (
      mediaType !== 'image/jpeg' &&
      mediaType !== 'image/png' &&
      mediaType !== 'image/gif' &&
      mediaType !== 'image/webp'
    ) {
      return null
    }

    return { mediaType, data }
  }

  function buildApiMessages(sessionId: string, excludeMessageId: string): ChatMessage[] {
    const sessionMessages = chatStore.getSession(sessionId)?.messages || []
    return sessionMessages
      .filter((m) => {
        if (m.id === excludeMessageId) return false
        const text = (m.llmContent || m.content || '').trim()
        const hasImages = m.role === 'user' && !!m.images && m.images.length > 0
        const hasAttachments = m.role === 'user' && !!m.attachments && m.attachments.length > 0
        // Drop empty/failed assistant placeholders from prior turns so providers never see empty assistant messages
        if (m.role === 'assistant' && !text) return false
        if (m.role === 'user' && !text && !hasImages && !hasAttachments) return false
        return true
      })
      .map((m) => {
        const baseText = (m.llmContent || m.content || '').trim()
        const attachmentText =
          m.role === 'user' && m.attachments && m.attachments.length > 0
            ? formatAttachmentsForLlm(m.attachments)
            : ''
        const combinedText = [baseText, attachmentText].filter(Boolean).join('\n\n')

        if (m.role === 'user' && m.images && m.images.length > 0) {
          const parts: ContentPart[] = []

          if (combinedText) {
            parts.push({ type: 'text', text: combinedText })
          }

          for (const img of m.images) {
            const parsed = parseImageDataUrl(img)
            if (!parsed) continue
            parts.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: parsed.mediaType,
                data: parsed.data,
              },
            })
          }

          if (parts.length > 0) {
            return {
              role: 'user' as const,
              content: parts,
            }
          }
        }

        return {
          role: m.role as 'user' | 'assistant' | 'system',
          content: m.role === 'user' ? combinedText : (m.llmContent || m.content),
        }
      })
  }

  async function resolveRequestMaxTokens(params: {
    modelId: string
    providerId?: ProviderId | null
    messages: ChatMessage[]
    systemPrompt?: string
    tools?: ToolDefinition[]
  }): Promise<number> {
    const userMaxTokens = settingsStore.modelParameters.maxTokens
    if (!settingsStore.autoAdaptModelLimits) {
      return userMaxTokens
    }

    const catalog = await ensureModelsDevCatalog({ waitIfMissing: true, timeoutMs: 6000 })
    const providerModels = params.providerId
      ? settingsStore.getProviderModels(params.providerId)
      : settingsStore.allCachedModels
    const modelInfo =
      providerModels.find((m) => m.id === params.modelId) ??
      settingsStore.allCachedModels.find((m) => m.id === params.modelId) ??
      null

    const providerConfig = params.providerId
      ? settingsStore.getProviderConfig(params.providerId)
      : undefined
    const apiSpec = params.providerId
      ? settingsStore.getProviderApiSpec(params.providerId)
      : undefined

    const limits = resolveModelLimits({
      modelId: params.modelId,
      providerId: params.providerId,
      baseUrl: providerConfig?.baseUrl,
      apiSpec,
      modelInfo,
      catalog,
    })

    const estimatedInputTokens = estimateInputTokens(
      params.messages,
      params.systemPrompt,
      params.tools
    )
    const runtimeCap = getRuntimeOutputCap(params.providerId, params.modelId)

    return computeEffectiveMaxTokens({
      userMaxTokens,
      autoAdapt: true,
      limits,
      estimatedInputTokens,
      runtimeCap,
    })
  }

  async function prepareMcpSession(signal: AbortSignal): Promise<McpToolSession | undefined> {
    if (settingsStore.enabledMcpServers.length === 0) {
      return undefined
    }
    return createMcpToolSession(
      settingsStore.enabledMcpServers,
      settingsStore.cachedMcpTools,
      (serverId, tools) => settingsStore.setMcpServerTools(serverId, tools),
      signal
    )
  }

  function createStepCallbacks(
    sessionId: string,
    assistantMessageId: string,
    abortController: AbortController
  ) {
    let thinkingStarted = false
    let thinkingFinished = false

    const isStale = () =>
      !chatStore.isSessionStreamActive(sessionId, abortController) ||
      abortController.signal.aborted

    const updateSteps = (updater: (steps: AgentStep[]) => AgentStep[]) => {
      const msg = chatStore
        .getSession(sessionId)
        ?.messages.find((m) => m.id === assistantMessageId)
      const current = msg?.agentSteps ? [...msg.agentSteps] : []
      chatStore.updateMessage(assistantMessageId, { agentSteps: updater(current) }, sessionId)
    }

    return {
      onThinkingDelta: (delta: string) => {
        if (isStale()) return
        if (!thinkingStarted) {
          thinkingStarted = true
          chatStore.updateMessage(
            assistantMessageId,
            { thinkingStartedAt: Date.now(), thinkingFinishedAt: undefined },
            sessionId
          )
        }
        chatStore.appendThinkingToMessage(assistantMessageId, delta, sessionId)
      },
      onTextDelta: (delta: string) => {
        if (isStale()) return
        if (thinkingStarted && !thinkingFinished) {
          thinkingFinished = true
          chatStore.updateMessage(
            assistantMessageId,
            { thinkingFinishedAt: Date.now() },
            sessionId
          )
        }
        chatStore.appendToMessage(assistantMessageId, delta, sessionId)
      },
      onStepStart: (step: AgentStep) => {
        if (isStale()) return
        if (thinkingStarted && !thinkingFinished) {
          thinkingFinished = true
          chatStore.updateMessage(
            assistantMessageId,
            { thinkingFinishedAt: Date.now() },
            sessionId
          )
        }
        updateSteps((steps) => [...steps, step])
      },
      onStepUpdate: (stepId: string, patch: Partial<AgentStep>) => {
        if (isStale()) return
        updateSteps((steps) =>
          steps.map((step) => (step.id === stepId ? { ...step, ...patch } : step))
        )
      },
    }
  }

  async function streamAssistantResponse(
    sessionId: string,
    assistantMessageId: string,
    targetModelId: string,
    targetProviderId?: ProviderId | null,
    streamOptions?: { disableTools?: boolean }
  ): Promise<void> {
    // Get provider for the model
    const selectedProviderId = targetProviderId ?? modelProviderId.value
    const provider = resolveProviderForModel(targetModelId, selectedProviderId)

    if (!provider) {
      const disabledProvider = getDisabledProviderForModel(targetModelId, selectedProviderId)
      const errMsg = disabledProvider
        ? t('errors.providerDisabled', { name: settingsStore.getProviderName(disabledProvider) })
        : t('errors.noProviderForModel', { model: targetModelId })
      error.value = errMsg
      chatStore.updateMessage(assistantMessageId, { error: errMsg }, sessionId)
      return
    }

    if (!provider.isConfigured()) {
      const errMsg = t('errors.providerNotConfigured', { name: provider.providerName })
      error.value = errMsg
      chatStore.updateMessage(assistantMessageId, { error: errMsg }, sessionId)
      return
    }

    const apiMessages = buildApiMessages(sessionId, assistantMessageId)

    // Create abort controller
    const abortController = new AbortController()
    chatStore.startSessionStream(sessionId, abortController)
    let mcpSession: McpToolSession | undefined

    try {
      // Get system prompt
      const systemPrompt = getSystemPrompt(settingsStore.currentSystemPrompt)

      if (!streamOptions?.disableTools) {
        mcpSession = await prepareMcpSession(abortController.signal)
      }

      if (
        mcpSession &&
        mcpSession.tools.length > 0 &&
        chatStore.isSessionStreamActive(sessionId, abortController) &&
        !abortController.signal.aborted
      ) {
        const baseCallbacks = createStepCallbacks(sessionId, assistantMessageId, abortController)
        let effectiveMaxTokens = await resolveRequestMaxTokens({
          modelId: targetModelId,
          providerId: provider.providerId,
          messages: apiMessages,
          systemPrompt,
          tools: mcpSession.tools,
        })

        for (let attempt = 0; attempt < 2; attempt += 1) {
          let hasAttemptOutput = false
          const wrappedCallbacks = {
            ...baseCallbacks,
            onThinkingDelta: (delta: string) => {
              hasAttemptOutput = true
              baseCallbacks.onThinkingDelta(delta)
            },
            onTextDelta: (delta: string) => {
              hasAttemptOutput = true
              baseCallbacks.onTextDelta(delta)
            },
            onStepStart: (step: AgentStep) => {
              hasAttemptOutput = true
              baseCallbacks.onStepStart(step)
            },
          }

          try {
            await runMcpToolChat({
              provider,
              sessionId,
              model: targetModelId,
              messages: apiMessages,
              systemPrompt,
              temperature: settingsStore.modelParameters.temperature,
              topP: settingsStore.modelParameters.topP,
              maxTokens: effectiveMaxTokens,
              frequencyPenalty: settingsStore.modelParameters.frequencyPenalty,
              presencePenalty: settingsStore.modelParameters.presencePenalty,
              reasoningEffort: settingsStore.reasoningEffort,
              openAIRequestMode: settingsStore.openAIRequestMode,
              mcpSession,
              signal: abortController.signal,
              ...wrappedCallbacks,
            })
            break
          } catch (err) {
            if (
              !abortController.signal.aborted &&
              !hasAttemptOutput &&
              attempt === 0 &&
              settingsStore.autoAdaptModelLimits &&
              err instanceof Error &&
              err.name !== 'AbortError'
            ) {
              const parsedCap = parseMaxTokensLimitFromError(err.message)
              if (parsedCap !== null && parsedCap < effectiveMaxTokens) {
                recordRuntimeOutputCap(provider.providerId, targetModelId, parsedCap)
                effectiveMaxTokens = parsedCap
                continue
              }
            }
            throw err
          }
        }
      } else if (
        chatStore.isSessionStreamActive(sessionId, abortController) &&
        !abortController.signal.aborted
      ) {
        let effectiveMaxTokens = await resolveRequestMaxTokens({
          modelId: targetModelId,
          providerId: provider.providerId,
          messages: apiMessages,
          systemPrompt,
        })

        for (let attempt = 0; attempt < 2; attempt += 1) {
          let hasAttemptOutput = false
          let shouldRetry = false

          // Stream response without tools
          const stream = provider.chatStream({
            model: targetModelId,
            messages: apiMessages,
            systemPrompt,
            temperature: settingsStore.modelParameters.temperature,
            topP: settingsStore.modelParameters.topP,
            maxTokens: effectiveMaxTokens,
            frequencyPenalty: settingsStore.modelParameters.frequencyPenalty,
            presencePenalty: settingsStore.modelParameters.presencePenalty,
            reasoningEffort: settingsStore.reasoningEffort,
            openAIRequestMode: settingsStore.openAIRequestMode,
            signal: abortController.signal,
          })

          for await (const chunk of stream) {
            // Check if streaming was aborted or superseded by a newer stream for this session
            if (
              !chatStore.isSessionStreamActive(sessionId, abortController) ||
              abortController.signal.aborted
            ) {
              break
            }

            if (
              (chunk.type === 'text' && chunk.content) ||
              (chunk.type === 'thinking' && chunk.content) ||
              chunk.type === 'tool_call'
            ) {
              hasAttemptOutput = true
            }

            if (
              chunk.type === 'error' &&
              !hasAttemptOutput &&
              attempt === 0 &&
              settingsStore.autoAdaptModelLimits
            ) {
              const parsedCap = parseMaxTokensLimitFromError(chunk.content)
              if (parsedCap !== null && parsedCap < effectiveMaxTokens) {
                recordRuntimeOutputCap(provider.providerId, targetModelId, parsedCap)
                effectiveMaxTokens = parsedCap
                shouldRetry = true
                break
              }
            }

            handleStreamChunk(sessionId, chunk, assistantMessageId)
          }

          if (
            shouldRetry &&
            chatStore.isSessionStreamActive(sessionId, abortController) &&
            !abortController.signal.aborted
          ) {
            continue
          }
          break
        }
      }
    } catch (err) {
      console.error('[useChat] Stream error:', err)
      if (!abortController.signal.aborted) {
        if (err instanceof Error) {
          if (err.name !== 'AbortError') {
            error.value = err.message
            chatStore.updateMessage(assistantMessageId, { error: err.message }, sessionId)
          }
        } else {
          const errMsg = t('errors.unknownErrorOccurred')
          error.value = errMsg
          chatStore.updateMessage(assistantMessageId, { error: errMsg }, sessionId)
        }
      }
    } finally {
      await mcpSession?.dispose()
      chatStore.finishSessionStream(sessionId, abortController)

      const assistantMessage = chatStore
        .getSession(sessionId)
        ?.messages.find((message) => message.id === assistantMessageId)
      if (assistantMessage?.thinking && !assistantMessage.thinkingFinishedAt) {
        chatStore.updateMessage(assistantMessageId, { thinkingFinishedAt: Date.now() }, sessionId)
      }
    }
  }

  /**
   * Send a message and get streaming response
   * @param content - Display content for UI (may be placeholder)
   * @param images - Optional images for multimodal
   * @param llmContent - Optional full content for LLM API (if different from display)
   */
  async function sendMessage(
    content: string,
    images?: string[],
    llmContent?: string,
    attachments?: ChatAttachment[],
    sendOptions?: { disableTools?: boolean }
  ): Promise<{ sessionId: string; userMessageId: string } | null> {
    if (
      !content.trim() &&
      (!images || images.length === 0) &&
      (!attachments || attachments.length === 0)
    ) {
      return null
    }

    error.value = null
    const targetModelId = modelId.value
    const targetProviderId = modelProviderId.value

    // Create or reuse active session synchronously before any await
    let targetSession = chatStore.currentSession
    if (!targetSession) {
      targetSession = chatStore.createSession(targetModelId, undefined, targetProviderId)
    } else {
      chatStore.setCurrentSessionModel(targetModelId, targetProviderId, targetSession.id)
    }
    const targetSessionId = targetSession.id

    // Bind session to the active tab/page immediately so switching tabs mid-stream keeps it intact
    options.onSessionActivated?.(targetSessionId)

    // Add user message (store display content and optionally llmContent)
    const userMessage = chatStore.addMessage(
      {
        role: 'user',
        content, // UI display content
        llmContent: llmContent || undefined, // Full LLM content if different
        images,
        attachments: attachments && attachments.length > 0 ? attachments : undefined,
      },
      targetSessionId
    )

    // Create placeholder for assistant message
    const assistantMessage = chatStore.addMessage(
      {
        role: 'assistant',
        content: '',
        thinking: '',
      },
      targetSessionId
    )

    await streamAssistantResponse(
      targetSessionId,
      assistantMessage.id,
      targetModelId,
      targetProviderId,
      sendOptions
    )
    return { sessionId: targetSessionId, userMessageId: userMessage.id }
  }

  /**
   * Run a browser-automation agent turn for the specified tab
   */
  async function sendAgentMessage(
    content: string,
    agentOptions: {
      tabId: number
      images?: string[]
      attachments?: ChatAttachment[]
      llmContent?: string
      driverKind?: BrowserDriverKind
      maxSteps?: number
      onConfirmAction?: (request: AgentConfirmRequest, signal: AbortSignal) => Promise<boolean>
    }
  ): Promise<{ sessionId: string; userMessageId: string } | null> {
    if (
      !content.trim() &&
      (!agentOptions.images || agentOptions.images.length === 0) &&
      (!agentOptions.attachments || agentOptions.attachments.length === 0)
    ) {
      return null
    }

    error.value = null
    const targetModelId = modelId.value
    const targetProviderId = modelProviderId.value

    let targetSession = chatStore.currentSession
    if (!targetSession) {
      targetSession = chatStore.createSession(targetModelId, undefined, targetProviderId)
    } else {
      chatStore.setCurrentSessionModel(targetModelId, targetProviderId, targetSession.id)
    }
    const targetSessionId = targetSession.id

    options.onSessionActivated?.(targetSessionId)

    const userMessage = chatStore.addMessage(
      {
        role: 'user',
        content,
        llmContent: agentOptions.llmContent || undefined,
        images: agentOptions.images,
        attachments:
          agentOptions.attachments && agentOptions.attachments.length > 0
            ? agentOptions.attachments
            : undefined,
      },
      targetSessionId
    )

    const assistantMessage = chatStore.addMessage(
      {
        role: 'assistant',
        content: '',
        thinking: '',
        agentSteps: [],
      },
      targetSessionId
    )

    const selectedProviderId = targetProviderId ?? modelProviderId.value
    const provider = resolveProviderForModel(targetModelId, selectedProviderId)

    if (!provider) {
      const disabledProvider = getDisabledProviderForModel(targetModelId, selectedProviderId)
      const errMsg = disabledProvider
        ? t('errors.providerDisabled', { name: settingsStore.getProviderName(disabledProvider) })
        : t('errors.noProviderForModel', { model: targetModelId })
      error.value = errMsg
      chatStore.updateMessage(assistantMessage.id, { error: errMsg }, targetSessionId)
      return { sessionId: targetSessionId, userMessageId: userMessage.id }
    }

    if (!provider.isConfigured()) {
      const errMsg = t('errors.providerNotConfigured', { name: provider.providerName })
      error.value = errMsg
      chatStore.updateMessage(assistantMessage.id, { error: errMsg }, targetSessionId)
      return { sessionId: targetSessionId, userMessageId: userMessage.id }
    }

    const apiMessages = buildApiMessages(targetSessionId, assistantMessage.id)
    const abortController = new AbortController()
    chatStore.startSessionStream(targetSessionId, abortController)

    const driver = createBrowserDriver(agentOptions.driverKind || 'scripting')
    const baseCallbacks = createStepCallbacks(targetSessionId, assistantMessage.id, abortController)
    const systemPrompt = getSystemPrompt(settingsStore.currentSystemPrompt)
    let mcpSession: McpToolSession | undefined

    try {
      mcpSession = await prepareMcpSession(abortController.signal)
      let effectiveMaxTokens = await resolveRequestMaxTokens({
        modelId: targetModelId,
        providerId: provider.providerId,
        messages: apiMessages,
        systemPrompt,
        tools: mcpSession?.tools,
      })

      for (let attempt = 0; attempt < 2; attempt += 1) {
        let hasAttemptOutput = false
        const wrappedCallbacks = {
          ...baseCallbacks,
          onThinkingDelta: (delta: string) => {
            hasAttemptOutput = true
            baseCallbacks.onThinkingDelta(delta)
          },
          onTextDelta: (delta: string) => {
            hasAttemptOutput = true
            baseCallbacks.onTextDelta(delta)
          },
          onStepStart: (step: AgentStep) => {
            hasAttemptOutput = true
            baseCallbacks.onStepStart(step)
          },
        }

        try {
          await runBrowserAgent({
            provider,
            driver,
            tabId: agentOptions.tabId,
            sessionId: targetSessionId,
            model: targetModelId,
            messages: apiMessages,
            systemPrompt,
            temperature: settingsStore.modelParameters.temperature,
            topP: settingsStore.modelParameters.topP,
            maxTokens: effectiveMaxTokens,
            frequencyPenalty: settingsStore.modelParameters.frequencyPenalty,
            presencePenalty: settingsStore.modelParameters.presencePenalty,
            reasoningEffort: settingsStore.reasoningEffort,
            openAIRequestMode: settingsStore.openAIRequestMode,
            maxSteps: agentOptions.maxSteps,
            mcpSession,
            signal: abortController.signal,
            ...wrappedCallbacks,
            onConfirmAction: agentOptions.onConfirmAction
              ? (request) => agentOptions.onConfirmAction!(request, abortController.signal)
              : undefined,
          })
          break
        } catch (err) {
          if (
            !abortController.signal.aborted &&
            !hasAttemptOutput &&
            attempt === 0 &&
            settingsStore.autoAdaptModelLimits &&
            err instanceof Error &&
            err.name !== 'AbortError'
          ) {
            const parsedCap = parseMaxTokensLimitFromError(err.message)
            if (parsedCap !== null && parsedCap < effectiveMaxTokens) {
              recordRuntimeOutputCap(provider.providerId, targetModelId, parsedCap)
              effectiveMaxTokens = parsedCap
              continue
            }
          }
          throw err
        }
      }
    } catch (err) {
      console.error('[useChat] Agent error:', err)
      if (!abortController.signal.aborted) {
        const message = err instanceof Error
          ? (err.name !== 'AbortError' ? err.message : '')
          : t('errors.unknownErrorOccurred')
        if (message) {
          error.value = message
          chatStore.updateMessage(assistantMessage.id, { error: message }, targetSessionId)
        }
      }
    } finally {
      await mcpSession?.dispose()
      chatStore.finishSessionStream(targetSessionId, abortController)
      const finalMsg = chatStore
        .getSession(targetSessionId)
        ?.messages.find((m) => m.id === assistantMessage.id)
      if (finalMsg?.thinking && !finalMsg.thinkingFinishedAt) {
        chatStore.updateMessage(assistantMessage.id, { thinkingFinishedAt: Date.now() }, targetSessionId)
      }
    }

    return { sessionId: targetSessionId, userMessageId: userMessage.id }
  }

  /**
   * Handle stream chunk
   */
  function handleStreamChunk(sessionId: string, chunk: StreamChunk, messageId: string) {
    const targetMessage = chatStore
      .getSession(sessionId)
      ?.messages.find((message) => message.id === messageId)
    const shouldFinishThinking =
      !!targetMessage?.thinking &&
      !!targetMessage.thinkingStartedAt &&
      !targetMessage.thinkingFinishedAt &&
      chunk.type !== 'thinking'

    if (shouldFinishThinking) {
      chatStore.updateMessage(messageId, { thinkingFinishedAt: Date.now() }, sessionId)
    }

    switch (chunk.type) {
      case 'text':
        chatStore.appendToMessage(messageId, chunk.content, sessionId)
        break
      case 'thinking':
        if (!chunk.content) break
        if (!targetMessage) break

        if (!targetMessage.thinkingStartedAt) {
          chatStore.updateMessage(
            messageId,
            {
              thinkingStartedAt: Date.now(),
              thinkingFinishedAt: undefined,
            },
            sessionId
          )
        }

        chatStore.appendThinkingToMessage(messageId, chunk.content, sessionId)
        break
      case 'error':
        error.value = chunk.content
        chatStore.updateMessage(messageId, { error: chunk.content }, sessionId)
        break
      case 'done':
        // Stream completed
        break
    }
  }

  /**
   * Stop streaming for the target (or current) session
   */
  function stopStreaming(sessionId?: string) {
    chatStore.stopStreaming(sessionId)
  }

  /**
   * Clear current conversation
   */
  function clearConversation() {
    chatStore.clearCurrentSession()
    error.value = null
  }

  /**
   * Regenerate last response
   */
  async function regenerate(targetAssistantMessageId?: string) {
    const targetSession = chatStore.currentSession
    if (!targetSession) return

    const targetSessionId = targetSession.id
    const targetModelId = modelId.value
    const targetProviderId = modelProviderId.value

    // Stop any ongoing stream for this session before regenerating
    if (chatStore.isSessionStreaming(targetSessionId)) {
      chatStore.stopStreaming(targetSessionId)
    }

    error.value = null
    chatStore.setCurrentSessionModel(targetModelId, targetProviderId, targetSessionId)
    const snapshot = targetSession.messages.slice()

    // Resolve which assistant message to regenerate
    let assistantIndex = -1
    if (targetAssistantMessageId) {
      assistantIndex = snapshot.findIndex((m) => m.id === targetAssistantMessageId)
    }
    if (assistantIndex === -1) {
      assistantIndex = snapshot.map((m) => m.role).lastIndexOf('assistant')
    }
    if (assistantIndex === -1) return

    // Find the user message immediately before that assistant message
    let userIndex = -1
    for (let i = assistantIndex - 1; i >= 0; i -= 1) {
      if (snapshot[i]?.role === 'user') {
        userIndex = i
        break
      }
    }
    if (userIndex === -1) return

    const userMessageId = snapshot[userIndex].id

    // Truncate conversation to that user message (drops the selected assistant and any later messages)
    chatStore.removeMessagesAfter(userMessageId, targetSessionId)

    // Create a new assistant placeholder and stream into it
    const assistantMessage = chatStore.addMessage(
      {
        role: 'assistant',
        content: '',
        thinking: '',
      },
      targetSessionId
    )

    await streamAssistantResponse(targetSessionId, assistantMessage.id, targetModelId, targetProviderId)
  }

  return {
    // State
    isLoading,
    isStreaming,
    error,
    messages,
    modelId,

    // Actions
    sendMessage,
    sendAgentMessage,
    stopStreaming,
    clearConversation,
    regenerate,
  }
}
