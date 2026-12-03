import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type { Message, ChatSession, DualColumnState, LayoutMode } from '@/types/chat'
import type { ProviderId } from '@/types/provider'
import { t } from '@/locales'

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
}

export const useChatStore = defineStore('chat', () => {
  // State
  const sessions = ref<ChatSession[]>([])
  const currentSessionId = ref<string | null>(null)
  const streamingSessions = ref<Record<string, boolean>>({})
  const streamControllers = new Map<string, AbortController>()
  const layoutMode = ref<LayoutMode>('single')
  const dualColumnState = ref<DualColumnState>({
    leftSessionId: null,
    rightSessionId: null,
    leftModelId: 'gpt-4o-mini',
    rightModelId: 'claude-3-5-sonnet-20241022',
  })

  // Getters
  const currentSession = computed(() =>
    sessions.value.find((s) => s.id === currentSessionId.value)
  )

  const currentMessages = computed(() => currentSession.value?.messages || [])

  const isStreaming = computed(() =>
    currentSessionId.value !== null && !!streamingSessions.value[currentSessionId.value]
  )

  const sortedSessions = computed(() =>
    [...sessions.value].sort((a, b) => b.updatedAt - a.updatedAt)
  )

  const hasActiveSession = computed(() => currentSession.value !== undefined)

  function getSession(sessionId?: string | null): ChatSession | undefined {
    const targetId = sessionId === undefined ? currentSessionId.value : sessionId
    if (!targetId) return undefined
    return sessions.value.find((s) => s.id === targetId)
  }

  function isSessionStreaming(sessionId?: string | null): boolean {
    const targetId = sessionId === undefined ? currentSessionId.value : sessionId
    return targetId !== null && !!streamingSessions.value[targetId]
  }

  function isSessionStreamActive(sessionId: string, controller: AbortController): boolean {
    return !!streamingSessions.value[sessionId] && streamControllers.get(sessionId) === controller
  }

  function deriveSessionTitleFromMessage(content: string): string {
    const normalized = content.replace(/\s+/g, ' ').trim()
    if (!normalized) {
      return t('chatStore.newChat', { n: sessions.value.length + 1 })
    }

    return normalized.length > 32 ? `${normalized.slice(0, 32)}...` : normalized
  }

  // Actions
  function createSession(modelId: string, title?: string, modelProviderId?: ProviderId | null): ChatSession {
    const session: ChatSession = {
      id: generateId(),
      title: title || t('chatStore.newChat', { n: sessions.value.length + 1 }),
      modelId,
      modelProviderId: modelProviderId ?? null,
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    sessions.value.unshift(session)
    currentSessionId.value = session.id
    return session
  }

  function selectSession(sessionId: string) {
    const session = sessions.value.find((s) => s.id === sessionId)
    if (session) {
      currentSessionId.value = sessionId
    }
  }

  function clearActiveSession() {
    currentSessionId.value = null
  }

  function deleteSession(sessionId: string) {
    if (isSessionStreaming(sessionId)) {
      stopStreaming(sessionId)
    }

    const index = sessions.value.findIndex((s) => s.id === sessionId)
    if (index !== -1) {
      sessions.value.splice(index, 1)
      if (currentSessionId.value === sessionId) {
        currentSessionId.value = null
      }
    }
  }

  function addMessage(message: Omit<Message, 'id' | 'timestamp'>, sessionId?: string): Message {
    const targetSession = getSession(sessionId)
    if (!targetSession) {
      throw new Error('No active session')
    }

    const newMessage: Message = {
      ...message,
      id: generateId(),
      timestamp: Date.now(),
    }

    targetSession.messages.push(newMessage)

    if (message.role === 'user' && targetSession.messages.length === 1) {
      targetSession.title = deriveSessionTitleFromMessage(
        message.content || message.attachments?.[0]?.name || ''
      )
    }

    targetSession.updatedAt = Date.now()

    return newMessage
  }

  function updateMessage(messageId: string, updates: Partial<Message>, sessionId?: string) {
    const targetSession = getSession(sessionId)
    if (!targetSession) return

    const message = targetSession.messages.find((m) => m.id === messageId)
    if (message) {
      Object.assign(message, updates)
      targetSession.updatedAt = Date.now()
    }
  }

  function appendToMessage(messageId: string, content: string, sessionId?: string) {
    const targetSession = getSession(sessionId)
    if (!targetSession) return

    const message = targetSession.messages.find((m) => m.id === messageId)
    if (message) {
      message.content += content
      targetSession.updatedAt = Date.now()
    }
  }

  function appendThinkingToMessage(messageId: string, content: string, sessionId?: string) {
    const targetSession = getSession(sessionId)
    if (!targetSession) return

    const message = targetSession.messages.find((m) => m.id === messageId)
    if (message) {
      message.thinking = `${message.thinking || ''}${content}`
      targetSession.updatedAt = Date.now()
    }
  }

  function deleteMessage(messageId: string, sessionId?: string) {
    const targetSession = getSession(sessionId)
    if (!targetSession) return

    const index = targetSession.messages.findIndex((m) => m.id === messageId)
    if (index !== -1) {
      targetSession.messages.splice(index, 1)
      targetSession.updatedAt = Date.now()
    }
  }

  function removeMessagesAfter(messageId: string, sessionId?: string) {
    const targetSession = getSession(sessionId)
    if (!targetSession) return

    const index = targetSession.messages.findIndex((m) => m.id === messageId)
    if (index === -1) return

    const keepCount = index + 1
    if (targetSession.messages.length > keepCount) {
      targetSession.messages.splice(keepCount)
      targetSession.updatedAt = Date.now()
    }
  }

  function clearCurrentSession() {
    if (currentSession.value) {
      currentSession.value.messages = []
      currentSession.value.updatedAt = Date.now()
    }
  }

  function setCurrentSessionModel(modelId: string, modelProviderId?: ProviderId | null, sessionId?: string) {
    const targetSession = getSession(sessionId)
    if (!targetSession) return

    targetSession.modelId = modelId
    if (modelProviderId !== undefined) {
      targetSession.modelProviderId = modelProviderId
    }
    targetSession.updatedAt = Date.now()
  }

  function startSessionStream(sessionId: string, controller: AbortController) {
    const existingController = streamControllers.get(sessionId)
    if (existingController && existingController !== controller) {
      try {
        if (typeof existingController.abort === 'function') {
          existingController.abort()
        }
      } catch (error) {
        console.warn('[chat store] Failed to abort superseded controller:', error)
      }
    }

    streamControllers.set(sessionId, controller)
    streamingSessions.value = {
      ...streamingSessions.value,
      [sessionId]: true,
    }
  }

  function finishSessionStream(sessionId: string, controller: AbortController) {
    if (streamControllers.get(sessionId) !== controller) {
      return
    }

    streamControllers.delete(sessionId)
    if (streamingSessions.value[sessionId]) {
      const next = { ...streamingSessions.value }
      delete next[sessionId]
      streamingSessions.value = next
    }
  }

  function stopStreaming(sessionId?: string | null) {
    const targetId = sessionId === undefined ? currentSessionId.value : sessionId
    if (!targetId) return

    if (streamingSessions.value[targetId]) {
      const next = { ...streamingSessions.value }
      delete next[targetId]
      streamingSessions.value = next
    }

    const controller = streamControllers.get(targetId)
    if (controller) {
      streamControllers.delete(targetId)
      try {
        if (typeof controller.abort === 'function') {
          controller.abort()
        }
      } catch (error) {
        console.warn('[chat store] Failed to abort:', error)
      }
    }
  }

  function setLayoutMode(mode: LayoutMode) {
    layoutMode.value = mode
  }

  function updateDualColumnState(updates: Partial<DualColumnState>) {
    Object.assign(dualColumnState.value, updates)
  }

  return {
    // State
    sessions,
    currentSessionId,
    streamingSessions,
    isStreaming,
    layoutMode,
    dualColumnState,
    // Getters
    currentSession,
    currentMessages,
    sortedSessions,
    hasActiveSession,
    getSession,
    isSessionStreaming,
    isSessionStreamActive,
    // Actions
    createSession,
    selectSession,
    clearActiveSession,
    deleteSession,
    addMessage,
    updateMessage,
    appendToMessage,
    appendThinkingToMessage,
    deleteMessage,
    removeMessagesAfter,
    clearCurrentSession,
    setCurrentSessionModel,
    startSessionStream,
    finishSessionStream,
    stopStreaming,
    setLayoutMode,
    updateDualColumnState,
  }
})
