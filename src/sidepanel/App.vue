<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useSettingsStore } from '@/stores/settings'
import { useChatStore } from '@/stores/chat'
import { useUIStore } from '@/stores/ui'
import { useChat } from '@/composables/useChat'
import { useContent } from '@/composables/useContent'
import { useActivePage, type ActivePageSnapshot } from '@/composables/useActivePage'
import type { AgentConfirmRequest } from '@/lib/agent/types'
import { AlertTriangle } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import {
  bindTabPageSession,
  cloneWindowTabSessionState,
  createEmptyWindowTabSessionState,
  deserializeWindowTabSessionState,
  mergeWindowTabSessionState,
  pruneStaleSessions,
  removeSessionFromState,
  removeTabFromState,
  replaceTabInState,
  resolveSessionForTab,
  unbindTabPageSession,
} from '@/lib/tabSessionMap'
import { waitForStoreHydration } from '@/stores/plugins/chromeStorage'
import type { ExtractedContent } from '@/lib/content/types'
import type { ChatAttachment } from '@/types/chat'
import type { ProviderId } from '@/types/provider'
import { AppHeader, FeatureGrid, SessionHistoryPanel } from '@/components/layout'
import { MessageList, InputGroup } from '@/components/chat'
import ShareImageDialog from '@/components/share/ShareImageDialog.vue'
import { PROVIDER_ICONS } from '@/assets/icons/providerIcons'
import { detectProvider } from '@/constants/providers'
import { ensureModelsDevCatalog } from '@/lib/llm/modelsDevCatalog'
import { getAdaptiveContentCharBudget, resolveModelLimits } from '@/lib/llm/modelLimits'
import { useLocaleSync } from '@/locales/sync'
import { t } from '@/locales'
import {
  SUMMARY_PROMPT,
  LINUX_DO_SUMMARY_PROMPT,
  YOUTUBE_SUBTITLE_SUMMARY_PROMPT,
  BILIBILI_SUBTITLE_SUMMARY_PROMPT,
} from '@/constants/prompts'

const settingsStore = useSettingsStore()
const chatStore = useChatStore()
const uiStore = useUIStore()

// Keep vue-i18n locale in sync with the language setting
useLocaleSync()
const { sendMessage, sendAgentMessage, stopStreaming, clearConversation, regenerate, isStreaming, messages } = useChat({
  onSessionActivated: (sessionId) => {
    bindCurrentTabSession(sessionId)
  },
})
const {
  extractCurrentTab,
  extractCurrentTabText,
  extractCurrentTabMarkdown,
  extractLinuxDoThreadText,
  extractSubtitles,
  getCurrentUrl,
  isLoading: isContentLoading,
  error: contentError,
} = useContent()

const shareOpen = ref(false)
const sharePageTitle = ref<string>('')
const sharePageUrl = ref<string>('')
const historyOpen = ref(false)
const actionNotice = ref<{ type: 'success' | 'error'; text: string } | null>(null)
const pendingConfirmations = ref<Record<string, {
  request: AgentConfirmRequest
  resolve: (approved: boolean) => void
}>>({})
const activeConfirmation = computed(() => {
  const sid = chatStore.currentSessionId
  return sid ? pendingConfirmations.value[sid]?.request ?? null : null
})
let actionNoticeTimer: number | null = null
const PENDING_SIDE_PANEL_ACTION_KEY = 'orangesidebar_pending_sidepanel_action'
const SETTINGS_STORAGE_KEY = 'orangesidebar_settings'
const PANEL_SESSION_CONTEXT_PREFIX = 'orangesidebar_panel_context_'
let handledPendingActionId: string | null = null
let isPanelContextReady = false
let tabSessionState = createEmptyWindowTabSessionState()

interface PendingSidePanelAction {
  id?: string
  type?: string
  tabId?: number
  createdAt?: number
}

const sortedSessions = computed(() => chatStore.sortedSessions)
const assistantLabel = computed(() => chatStore.currentSession?.modelId || settingsStore.defaultModel || t('common.assistant'))
const assistantAvatarSvg = computed(() => {
  const modelId = chatStore.currentSession?.modelId || settingsStore.defaultModel
  const preferredProviderId = chatStore.currentSession?.modelProviderId || settingsStore.defaultModelProviderId
  if (!modelId) return ''

  if (preferredProviderId) {
    const preferredIcon = settingsStore.getProviderConfig(preferredProviderId).iconSvg || PROVIDER_ICONS[preferredProviderId] || ''
    if (preferredIcon) {
      return preferredIcon
    }
  }

  for (const [providerId, models] of Object.entries(settingsStore.cachedModels) as Array<
    [ProviderId, { id: string }[]]
  >) {
    if (preferredProviderId && providerId !== preferredProviderId) continue
    if (models?.some((model) => model.id === modelId)) {
      return settingsStore.getProviderConfig(providerId).iconSvg || PROVIDER_ICONS[providerId] || ''
    }
  }

  const detectedProviderId = detectProvider(modelId)
  if (!detectedProviderId) return ''

  return settingsStore.getProviderConfig(detectedProviderId).iconSvg || PROVIDER_ICONS[detectedProviderId] || ''
})

function formatSummaryContext(extracted: ExtractedContent): string {
  const metadataLines = [
    ['title', extracted.title],
    ['author', extracted.author || extracted.byline],
    ['site', extracted.siteName],
    ['published', extracted.published],
    ['source', extracted.url],
    ['domain', extracted.domain],
    ['language', extracted.language],
    ['description', extracted.description || extracted.excerpt],
    ['word_count', extracted.wordCount?.toString()],
  ].filter(([, value]) => value)

  const frontmatter = metadataLines.length > 0
    ? `---\n${metadataLines.map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n')}\n---\n\n`
    : ''

  return `${frontmatter}${extracted.textContent}`.trim()
}

async function copyToClipboard(content: string) {
  try {
    await navigator.clipboard.writeText(content)
  } catch {
    const textarea = document.createElement('textarea')
    textarea.value = content
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.focus()
    textarea.select()
    try {
      document.execCommand('copy')
    } finally {
      document.body.removeChild(textarea)
    }
  }
}

function showActionNotice(type: 'success' | 'error', text: string) {
  actionNotice.value = { type, text }

  if (actionNoticeTimer !== null) {
    window.clearTimeout(actionNoticeTimer)
  }

  actionNoticeTimer = window.setTimeout(() => {
    actionNotice.value = null
    actionNoticeTimer = null
  }, type === 'error' ? 4000 : 2400)
}

// Feature handlers
async function handleSummary() {
  const generation = getPageGeneration()
  const url = await getCurrentUrl()
  if (getPageGeneration() !== generation) return

  const isLinuxDoThread = (() => {
    if (!url) return false
    try {
      const { hostname, pathname } = new URL(url)
      const isLinuxDoHost = hostname === 'linux.do' || hostname.endsWith('.linux.do')
      if (!isLinuxDoHost) return false
      return (
        /\/topic\/\d+/.test(pathname) ||
        /\/t\/[^/]+\/\d+/.test(pathname) ||
        /\/t\/\d+/.test(pathname)
      )
    } catch {
      return false
    }
  })()

  const extracted = isLinuxDoThread
    ? null
    : await extractCurrentTab()
  if (getPageGeneration() !== generation) return

  const content = isLinuxDoThread
    ? await extractLinuxDoThreadText({ maxPosts: 40, headPosts: 15, maxPostChars: 1200 })
    : extracted
      ? formatSummaryContext(extracted)
      : await extractCurrentTabText()
  if (getPageGeneration() !== generation) return

  const normalizedContent = content?.trim()
  if (normalizedContent) {
    const charBudget = await getActiveContentCharBudget('web')
    if (getPageGeneration() !== generation) return
    const truncatedContent = normalizedContent.length > charBudget
      ? normalizedContent.slice(0, charBudget) + '\n\n' + t('sidepanel.contentTruncated')
      : normalizedContent
    const prompt = isLinuxDoThread ? LINUX_DO_SUMMARY_PROMPT : SUMMARY_PROMPT
    const llmContent = `${prompt}${truncatedContent}`
    const displayContent = isLinuxDoThread
      ? t('sidepanel.summaryLinuxDoDisplay', { n: truncatedContent.length.toLocaleString() })
      : t('sidepanel.summaryWebDisplay', { n: truncatedContent.length.toLocaleString() })
    sendMessage(displayContent, undefined, llmContent, undefined, { disableTools: true })
  } else {
    showActionNotice('error', t('sidepanel.extractPageFailed', { detail: extractFailedDetail() }))
  }
}

async function getActiveContentCharBudget(kind: 'web' | 'pdf' | 'subtitles' | 'tab'): Promise<number> {
  if (!settingsStore.autoAdaptModelLimits) {
    return getAdaptiveContentCharBudget(kind)
  }

  const modelId = chatStore.currentSession?.modelId || settingsStore.defaultModel
  const providerId = chatStore.currentSession?.modelProviderId || settingsStore.defaultModelProviderId
  const catalog = await ensureModelsDevCatalog({ waitIfMissing: false })
  const providerModels = providerId
    ? settingsStore.getProviderModels(providerId)
    : settingsStore.allCachedModels
  const modelInfo =
    providerModels.find((m) => m.id === modelId) ??
    settingsStore.allCachedModels.find((m) => m.id === modelId) ??
    null
  const providerConfig = providerId ? settingsStore.getProviderConfig(providerId) : undefined
  const apiSpec = providerId ? settingsStore.getProviderApiSpec(providerId) : undefined

  const limits = resolveModelLimits({
    modelId,
    providerId,
    baseUrl: providerConfig?.baseUrl,
    apiSpec,
    modelInfo,
    catalog,
  })

  return getAdaptiveContentCharBudget(kind, limits.context)
}

function extractFailedDetail(): string {
  return contentError.value
    ? t('sidepanel.failedReason', { error: contentError.value })
    : t('sidepanel.extractPageFailedHint')
}

async function handleTranslate() {
  const generation = getPageGeneration()
  const content = await extractCurrentTabText()
  if (getPageGeneration() !== generation) return

  const normalizedContent = content?.trim()
  if (normalizedContent) {
    const charBudget = await getActiveContentCharBudget('web')
    if (getPageGeneration() !== generation) return
    const truncatedContent = normalizedContent.length > charBudget
      ? normalizedContent.slice(0, charBudget) + '\n\n' + t('sidepanel.contentTruncated')
      : normalizedContent
    const llmContent = `请将以下内容翻译成中文：\n\n${truncatedContent}`
    const displayContent = t('sidepanel.translateDisplay', { n: truncatedContent.length.toLocaleString() })
    sendMessage(displayContent, undefined, llmContent, undefined, { disableTools: true })
  } else {
    showActionNotice('error', t('sidepanel.extractPageFailed', { detail: extractFailedDetail() }))
  }
}

async function handlePdf() {
  const generation = getPageGeneration()
  const content = await extractCurrentTabText()
  if (getPageGeneration() !== generation) return

  const normalizedContent = content?.trim()
  if (normalizedContent) {
    const charBudget = await getActiveContentCharBudget('pdf')
    if (getPageGeneration() !== generation) return
    const truncatedContent = normalizedContent.length > charBudget
      ? normalizedContent.slice(0, charBudget) + '\n\n' + t('sidepanel.contentTruncated')
      : normalizedContent
    const llmContent = `请帮我分析以下 PDF 文档内容：\n\n${truncatedContent}`
    const displayContent = t('sidepanel.pdfDisplay', { n: truncatedContent.length.toLocaleString() })
    sendMessage(displayContent, undefined, llmContent, undefined, { disableTools: true })
  } else {
    const detail = contentError.value
      ? t('sidepanel.failedReason', { error: contentError.value })
      : t('sidepanel.extractPdfFailedHint')
    showActionNotice('error', t('sidepanel.extractPdfFailed', { detail }))
  }
}

async function handleSubtitles() {
  const generation = getPageGeneration()
  const subtitles = await extractSubtitles('text_with_timestamps')
  if (getPageGeneration() !== generation) return

  const normalizedSubtitles = subtitles?.trim()
  if (normalizedSubtitles) {
    const charBudget = await getActiveContentCharBudget('subtitles')
    if (getPageGeneration() !== generation) return
    const truncatedSubtitles = normalizedSubtitles.length > charBudget
      ? normalizedSubtitles.slice(0, charBudget) + '\n\n' + t('sidepanel.subtitlesTruncated')
      : normalizedSubtitles

    const url = await getCurrentUrl()
    if (getPageGeneration() !== generation) return

    const isBilibili = url?.includes('bilibili.com')
    const subtitlePrompt = isBilibili
      ? BILIBILI_SUBTITLE_SUMMARY_PROMPT
      : YOUTUBE_SUBTITLE_SUMMARY_PROMPT

    const llmContent = `${subtitlePrompt}${truncatedSubtitles}`
    const platformName = isBilibili ? 'Bilibili' : 'YouTube'
    const displayContent = t('sidepanel.subtitlesDisplay', {
      platform: platformName,
      n: truncatedSubtitles.length.toLocaleString(),
    })
    sendMessage(displayContent, undefined, llmContent, undefined, { disableTools: true })
  } else {
    const detail = contentError.value
      ? t('sidepanel.failedReason', { error: contentError.value })
      : t('sidepanel.extractSubtitlesFailedHint')
    showActionNotice('error', t('sidepanel.extractSubtitlesFailed', { detail }))
  }
}

async function handleMarkdown() {
  const generation = getPageGeneration()
  const markdown = await extractCurrentTabMarkdown()
  if (getPageGeneration() !== generation) return

  if (markdown) {
    await copyToClipboard(markdown)
    if (getPageGeneration() !== generation) return
    showActionNotice('success', t('sidepanel.markdownCopied', { n: markdown.length.toLocaleString() }))
  } else {
    const detail = contentError.value
      ? t('sidepanel.failedReason', { error: contentError.value })
      : t('sidepanel.markdownFailedHint')
    showActionNotice('error', t('sidepanel.markdownFailed', { detail }))
  }
}

interface SelectedTab {
  type: 'all' | 'single'
  tabId?: number
  tabTitle?: string
}

function requestAgentConfirmation(
  request: AgentConfirmRequest,
  signal: AbortSignal
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false

    const finish = (approved: boolean) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      if (pendingConfirmations.value[request.sessionId]?.request.stepId === request.stepId) {
        const next = { ...pendingConfirmations.value }
        delete next[request.sessionId]
        pendingConfirmations.value = next
      }
      resolve(approved)
    }

    const onAbort = () => finish(false)
    signal.addEventListener('abort', onAbort, { once: true })

    pendingConfirmations.value = {
      ...pendingConfirmations.value,
      [request.sessionId]: {
        request,
        resolve: finish,
      },
    }
  })
}

function resolveSessionConfirmation(sessionId: string | null | undefined, approved: boolean) {
  if (!sessionId) return
  const entry = pendingConfirmations.value[sessionId]
  if (entry) {
    entry.resolve(approved)
  }
}

function clearAllConfirmations() {
  for (const entry of Object.values(pendingConfirmations.value)) {
    entry.resolve(false)
  }
  pendingConfirmations.value = {}
}

async function handleSend(
  content: string,
  images?: string[],
  selectedTabs?: SelectedTab[],
  attachments?: ChatAttachment[]
) {
  let llmContent: string | undefined
  let displayContent = content
  let hasTabContext = false
  
  if (selectedTabs && selectedTabs.length > 0) {
    const generation = getPageGeneration()
    let combinedContent = ''
    let tabsToProcess: { id?: number; title: string }[] = []

    if (selectedTabs[0].type === 'all') {
      const allTabs = await chrome.tabs.query({ currentWindow: true })
      if (getPageGeneration() !== generation) return
      tabsToProcess = allTabs.map(t2 => ({ id: t2.id, title: t2.title || t('common.untitled') }))
    } else {
      tabsToProcess = selectedTabs.map(t2 => ({ id: t2.tabId, title: t2.tabTitle || t('common.untitled') }))
    }

    const tabCharBudget = await getActiveContentCharBudget('tab')
    if (getPageGeneration() !== generation) return

    // Extract content from each tab sequentially
    for (const tab of tabsToProcess) {
      if (tab.id) {
        try {
          const [{ result: text }] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: () => {
              return document.body.innerText || ''
            }
          })
          
          if (text) {
            const truncated = text.length > tabCharBudget
              ? text.slice(0, tabCharBudget) + '... ' + t('sidepanel.tabContentTruncated')
              : text
            combinedContent += `\n\n${t('sidepanel.contentFromTab', { title: tab.title })}\n${truncated}\n`
          }
        } catch (err) {
          console.warn(`Could not extract content from tab ${tab.id}:`, err)
          combinedContent += `\n\n${t('sidepanel.contentFromTabFailed', { title: tab.title })}\n`
        }
      }
    }

    if (getPageGeneration() !== generation) return

    if (combinedContent) {
      hasTabContext = true
      llmContent = `${content}\n\n${t('sidepanel.contextFromTabs', { n: tabsToProcess.length })}\n${combinedContent}`
      displayContent = `${content} ${t('sidepanel.contextBadge', { n: tabsToProcess.length })}`
    }
  }

  let sent: { sessionId: string; userMessageId: string } | null = null

  if (uiStore.agentMode) {
    const snapshot = getSnapshot()
    let targetTabId = snapshot.tabId
    if (targetTabId === null && typeof chrome !== 'undefined' && chrome.tabs) {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true })
      targetTabId = activeTab?.id ?? null
    }
    if (targetTabId === null) {
      showActionNotice('error', t('chat.agent.noActiveTab'))
      return
    }
    sent = await sendAgentMessage(displayContent, {
      tabId: targetTabId,
      images,
      attachments,
      llmContent,
      driverKind: 'scripting',
      onConfirmAction: requestAgentConfirmation,
    })
  } else {
    sent = await sendMessage(displayContent, images, llmContent, attachments)
  }

  // Cleanup: Find that user message and clear its voluminous tab context
  // so subsequent turns don't carry the dead weight.
  if (sent && hasTabContext && llmContent) {
    const sentSession = chatStore.getSession(sent.sessionId)
    const targetUserMsg = sentSession?.messages.find((m) => m.id === sent.userMessageId)
    if (targetUserMsg?.llmContent) {
      chatStore.updateMessage(
        sent.userMessageId,
        {
          llmContent: `${content}\n\n${t('sidepanel.tabContextUsedOnce')}`,
        },
        sent.sessionId
      )
    }
  }
}

function handleStop() {
  resolveSessionConfirmation(chatStore.currentSessionId, false)
  stopStreaming()
}

function handleCopy(content: string) {
  void copyToClipboard(content)
}

function handleRegenerate(messageId: string) {
  regenerate(messageId)
}

function handleClearConversation() {
  resolveSessionConfirmation(chatStore.currentSessionId, false)
  if (chatStore.isStreaming) {
    stopStreaming()
  }
  clearConversation()
}

function handleSelectSession(sessionId: string) {
  chatStore.selectSession(sessionId)
  bindCurrentTabSession(sessionId)
  historyOpen.value = false
}

function handleDeleteSession(sessionId: string) {
  resolveSessionConfirmation(sessionId, false)
  if (chatStore.isSessionStreaming(sessionId)) {
    stopStreaming(sessionId)
  }
  removeSessionFromState(tabSessionState, sessionId)
  chatStore.deleteSession(sessionId)
  persistTabSessionState()
}

function handleNewChat() {
  resolveSessionConfirmation(chatStore.currentSessionId, false)
  if (chatStore.isStreaming) {
    stopStreaming()
  }
  chatStore.clearActiveSession()
  unbindCurrentTabSession()
  historyOpen.value = false
}

function handlePageSwitch(next: ActivePageSnapshot) {
  historyOpen.value = false
  shareOpen.value = false
  actionNotice.value = null
  if (actionNoticeTimer !== null) {
    window.clearTimeout(actionNoticeTimer)
    actionNoticeTimer = null
  }
  if (uiStore.agentMode) {
    if (chatStore.currentSessionId && next.tabId !== null) {
      bindTabPageSession(tabSessionState, next.tabId, next.pageKey, chatStore.currentSessionId)
      persistTabSessionState(next.windowId)
    }
    return
  }
  syncActiveSessionForSnapshot(next)
}

const { getSnapshot, getPageGeneration } = useActivePage({
  onPageChange: (next) => {
    handlePageSwitch(next)
  },
  onPageKeyResolved: (snapshot) => {
    if (uiStore.agentMode) {
      if (chatStore.currentSessionId && snapshot.tabId !== null) {
        bindTabPageSession(tabSessionState, snapshot.tabId, snapshot.pageKey, chatStore.currentSessionId)
        persistTabSessionState(snapshot.windowId)
      }
      return
    }
    syncActiveSessionForSnapshot(snapshot)
  },
  onTabRemoved: (tabId) => {
    removeTabFromState(tabSessionState, tabId)
    persistTabSessionState()
  },
  onTabReplaced: (addedTabId, removedTabId) => {
    replaceTabInState(tabSessionState, addedTabId, removedTabId)
    persistTabSessionState()
  },
  onReady: (initial) => {
    void initPanelSessionContext(initial)
  },
})

function persistTabSessionState(windowIdOverride?: number | null) {
  const targetWindowId = windowIdOverride ?? getSnapshot().windowId
  if (!isPanelContextReady || targetWindowId === null || typeof chrome === 'undefined' || !chrome.storage?.session) {
    return
  }

  const key = `${PANEL_SESSION_CONTEXT_PREFIX}${targetWindowId}`
  const payload = cloneWindowTabSessionState(tabSessionState)

  void chrome.storage.session.set({ [key]: payload }).catch((error) => {
    console.warn('[sidepanel] Failed to persist panel session context:', error)
  })
}

function bindCurrentTabSession(sessionId: string) {
  const snapshot = getSnapshot()
  if (snapshot.tabId === null) return
  bindTabPageSession(tabSessionState, snapshot.tabId, snapshot.pageKey, sessionId)
  persistTabSessionState(snapshot.windowId)
}

function unbindCurrentTabSession() {
  const snapshot = getSnapshot()
  if (snapshot.tabId === null) return
  unbindTabPageSession(tabSessionState, snapshot.tabId, snapshot.pageKey)
  persistTabSessionState(snapshot.windowId)
}

function syncActiveSessionForSnapshot(snapshot: ActivePageSnapshot) {
  if (snapshot.tabId === null) {
    chatStore.clearActiveSession()
    return
  }

  const savedSessionId = resolveSessionForTab(tabSessionState, snapshot.tabId, snapshot.pageKey)
  if (savedSessionId && chatStore.getSession(savedSessionId)) {
    if (chatStore.currentSessionId !== savedSessionId) {
      chatStore.selectSession(savedSessionId)
    }
  } else {
    if (savedSessionId) {
      removeSessionFromState(tabSessionState, savedSessionId)
    }
    chatStore.clearActiveSession()
  }

  persistTabSessionState(snapshot.windowId)
}

async function initPanelSessionContext(initial: ActivePageSnapshot) {
  try {
    if (
      initial.windowId === null ||
      typeof chrome === 'undefined' ||
      !chrome.storage?.session
    ) {
      return
    }

    const startGeneration = getPageGeneration()
    const key = `${PANEL_SESSION_CONTEXT_PREFIX}${initial.windowId}`
    const [sessionResult, pendingResult] = await Promise.all([
      chrome.storage.session.get(key),
      chrome.storage.local.get(PENDING_SIDE_PANEL_ACTION_KEY),
      waitForStoreHydration('chat'),
    ])

    const hydrated = deserializeWindowTabSessionState(sessionResult[key])
    tabSessionState = mergeWindowTabSessionState(hydrated, tabSessionState)

    const validSessionIds = new Set(chatStore.sessions.map((session) => session.id))
    pruneStaleSessions(tabSessionState, validSessionIds)

    if (
      pendingResult[PENDING_SIDE_PANEL_ACTION_KEY] ||
      handledPendingActionId !== null ||
      getPageGeneration() !== startGeneration ||
      chatStore.currentSessionId !== null
    ) {
      return
    }

    syncActiveSessionForSnapshot(initial)
  } catch (error) {
    console.warn('[sidepanel] Failed to restore panel session context:', error)
  } finally {
    isPanelContextReady = true
    persistTabSessionState(initial.windowId)
  }
}

function handleToggleHistory() {
  historyOpen.value = !historyOpen.value
}

function hydrateSettingsFromStorage() {
  return new Promise<void>((resolve) => {
    chrome.storage.local.get(SETTINGS_STORAGE_KEY, (result) => {
      const savedSettings = result[SETTINGS_STORAGE_KEY]
      if (savedSettings && typeof savedSettings === 'object') {
        settingsStore.$patch(savedSettings)
      }
      resolve()
    })
  })
}

async function consumePendingSidePanelAction(action: PendingSidePanelAction | null | undefined) {
  if (!action || action.type !== 'summary' || !action.id || handledPendingActionId === action.id) {
    return
  }

  handledPendingActionId = action.id
  await chrome.storage.local.remove(PENDING_SIDE_PANEL_ACTION_KEY)
  await Promise.all([hydrateSettingsFromStorage(), waitForStoreHydration('chat')])

  if (chatStore.isStreaming) {
    stopStreaming()
  }

  chatStore.clearActiveSession()
  unbindCurrentTabSession()
  await handleSummary()
}

function handlePendingActionStorageChange(
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
) {
  if (areaName !== 'local') return
  const action = changes[PENDING_SIDE_PANEL_ACTION_KEY]?.newValue as PendingSidePanelAction | undefined
  void consumePendingSidePanelAction(action)
}

async function handleShareConversation() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    sharePageTitle.value = tab?.title || t('common.untitled')
    sharePageUrl.value = tab?.url || ''
  } catch {
    sharePageTitle.value = t('common.untitled')
    sharePageUrl.value = ''
  } finally {
    shareOpen.value = true
  }
}

onMounted(() => {
  settingsStore.applyTheme()
  chrome.storage.local.get(PENDING_SIDE_PANEL_ACTION_KEY, (result) => {
    void consumePendingSidePanelAction(result[PENDING_SIDE_PANEL_ACTION_KEY] as PendingSidePanelAction | undefined)
  })
  chrome.storage.onChanged.addListener(handlePendingActionStorageChange)
})

onBeforeUnmount(() => {
  clearAllConfirmations()
  chrome.storage.onChanged.removeListener(handlePendingActionStorageChange)
  if (actionNoticeTimer !== null) {
    window.clearTimeout(actionNoticeTimer)
    actionNoticeTimer = null
  }
})
</script>

<template>
  <div class="relative flex flex-col h-screen bg-background overflow-hidden">
    <!-- Header -->
    <AppHeader
      :has-messages="messages.length > 0"
      :history-open="historyOpen"
      @clear="handleClearConversation"
      @share="handleShareConversation"
      @new-chat="handleNewChat"
      @toggle-history="handleToggleHistory"
    />

    <ShareImageDialog
      :open="shareOpen"
      :messages="messages"
      :page-title="sharePageTitle"
      :page-url="sharePageUrl"
      @update:open="(val) => (shareOpen = val)"
    />

    <div
      v-if="historyOpen"
      class="absolute right-3 top-[4.25rem] z-30 w-[min(24rem,calc(100%-1.5rem))]"
    >
      <SessionHistoryPanel
        class="shadow-2xl"
        :sessions="sortedSessions"
        :current-session-id="chatStore.currentSessionId"
        :disabled="isStreaming"
        @select="handleSelectSession"
        @create="handleNewChat"
        @delete="handleDeleteSession"
      />
    </div>

    <button
      v-if="historyOpen"
      class="absolute inset-x-0 bottom-0 top-[4rem] z-20 bg-transparent"
      :aria-label="$t('layout.closeHistory')"
      @click="historyOpen = false"
    />

    <!-- Feature Grid -->
    <FeatureGrid
      :loading="isContentLoading"
      :disabled="isStreaming"
      :collapsed="messages.length > 0"
      @summary="handleSummary"
      @translate="handleTranslate"
      @pdf="handlePdf"
      @subtitles="handleSubtitles"
      @markdown="handleMarkdown"
    />

    <div
      v-if="actionNotice"
      class="pointer-events-none absolute left-1/2 top-[4.5rem] z-40 -translate-x-1/2 max-w-[calc(100%-1.5rem)] w-max text-center rounded-xl px-3 py-2 text-xs shadow-lg backdrop-blur-sm"
      :class="actionNotice.type === 'success'
        ? 'border border-emerald-500/30 bg-emerald-50/95 dark:bg-emerald-950/90 text-emerald-700 dark:text-emerald-300'
        : 'border border-destructive/30 bg-red-50/95 dark:bg-red-950/90 text-destructive'"
    >
      {{ actionNotice.text }}
    </div>

    <!-- Separator -->
    <div class="h-px bg-border flex-shrink-0" />

    <!-- Messages -->
    <MessageList
      :session-id="chatStore.currentSessionId"
      :messages="messages"
      :assistant-label="assistantLabel"
      :assistant-avatar-svg="assistantAvatarSvg"
      :is-streaming="isStreaming"
      class="flex-1 min-h-0"
      @copy="handleCopy"
      @regenerate="handleRegenerate"
    />

    <!-- Agent Confirmation Bar -->
    <div
      v-if="activeConfirmation"
      class="mx-3 mb-2 rounded-xl border border-amber-500/40 bg-amber-50/90 dark:bg-amber-950/40 px-3 py-2.5 text-xs flex-shrink-0"
    >
      <div class="flex items-start gap-2">
        <AlertTriangle class="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600 dark:text-amber-400" />
        <div class="min-w-0 flex-1">
          <div class="font-semibold text-foreground">
            {{ $t('chat.agent.confirmTitle') }}
          </div>
          <div class="mt-0.5 text-muted-foreground break-words">
            {{ activeConfirmation.title }} ({{ activeConfirmation.detail }})
          </div>
          <div class="mt-0.5 text-[11px] text-muted-foreground/80">
            {{ $t('chat.agent.confirmHint') }}
          </div>
          <div class="mt-2 flex items-center gap-2">
            <Button
              size="sm"
              class="h-7 px-3 text-xs"
              @click="resolveSessionConfirmation(activeConfirmation.sessionId, true)"
            >
              {{ $t('chat.agent.approve') }}
            </Button>
            <Button
              variant="outline"
              size="sm"
              class="h-7 px-3 text-xs"
              @click="resolveSessionConfirmation(activeConfirmation.sessionId, false)"
            >
              {{ $t('chat.agent.reject') }}
            </Button>
          </div>
        </div>
      </div>
    </div>

    <!-- Input -->
    <InputGroup
      :is-streaming="isStreaming"
      :agent-mode="uiStore.agentMode"
      class="flex-shrink-0"
      @update:agent-mode="uiStore.setAgentMode"
      @send="handleSend"
      @stop="handleStop"
      @notice="(notice) => showActionNotice(notice.type, notice.text)"
    />
  </div>
</template>

<style scoped>
</style>
