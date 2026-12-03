<script setup lang="ts">
import { ref, watch, nextTick, onBeforeUnmount } from 'vue'
import { ScrollArea } from '@/components/ui/scroll-area'
import MessageItem from './MessageItem.vue'
import type { Message } from '@/types/chat'

interface Props {
  sessionId?: string | null
  messages: Message[]
  assistantLabel?: string
  assistantAvatarSvg?: string
  isStreaming?: boolean
}

const props = defineProps<Props>()

const emit = defineEmits<{
  copy: [content: string]
  regenerate: [messageId: string]
}>()

const scrollAreaRef = ref<InstanceType<typeof ScrollArea> | null>(null)
const contentRef = ref<HTMLElement | null>(null)

let settleObserver: ResizeObserver | null = null
let settleTimer: number | null = null
let settleViewport: HTMLElement | null = null

function getViewport(): HTMLElement | null {
  const root = scrollAreaRef.value?.$el as HTMLElement | undefined
  if (!root || typeof root.querySelector !== 'function') return null
  return (
    root.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ||
    root.querySelector<HTMLElement>('[data-reka-scroll-area-viewport]') ||
    root.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]')
  )
}

function scrollToBottom() {
  const viewport = getViewport()
  if (viewport) {
    viewport.scrollTop = viewport.scrollHeight
  }
}

function stopSettleObserver() {
  if (settleObserver) {
    settleObserver.disconnect()
    settleObserver = null
  }
  if (settleTimer !== null) {
    window.clearTimeout(settleTimer)
    settleTimer = null
  }
  if (settleViewport) {
    settleViewport.removeEventListener('wheel', stopSettleObserver)
    settleViewport.removeEventListener('pointerdown', stopSettleObserver)
    settleViewport.removeEventListener('touchstart', stopSettleObserver)
    settleViewport = null
  }
}

async function scrollToBottomWhenSettled() {
  stopSettleObserver()
  await nextTick()
  scrollToBottom()

  requestAnimationFrame(() => {
    scrollToBottom()
  })

  const viewport = getViewport()
  const content = contentRef.value
  if (!viewport || !content) return

  settleViewport = viewport
  viewport.addEventListener('wheel', stopSettleObserver, { passive: true, once: true })
  viewport.addEventListener('pointerdown', stopSettleObserver, { passive: true, once: true })
  viewport.addEventListener('touchstart', stopSettleObserver, { passive: true, once: true })

  if (typeof ResizeObserver !== 'undefined') {
    settleObserver = new ResizeObserver(() => {
      scrollToBottom()
    })
    settleObserver.observe(content)
  }

  settleTimer = window.setTimeout(() => {
    stopSettleObserver()
  }, 500)
}

// Scroll to the latest message when switching/opening a conversation
watch(
  [() => props.sessionId, () => props.messages[props.messages.length - 1]?.id],
  ([nextSessionId, nextLastId], prev) => {
    const prevSessionId = prev?.[0]
    const prevLastId = prev?.[1]
    if (props.messages.length === 0) return
    if (nextSessionId !== prevSessionId || (!prevLastId && nextLastId)) {
      void scrollToBottomWhenSettled()
    }
  },
  { immediate: true }
)

// Auto scroll to bottom when new messages arrive
watch(
  () => props.messages.length,
  async () => {
    await nextTick()
    scrollToBottom()
  }
)

// Also scroll when streaming content updates
watch(
  () => props.messages[props.messages.length - 1]?.content,
  async () => {
    if (props.isStreaming) {
      await nextTick()
      scrollToBottom()
    }
  }
)

watch(
  () => props.messages[props.messages.length - 1]?.thinking,
  async () => {
    if (props.isStreaming) {
      await nextTick()
      scrollToBottom()
    }
  }
)

watch(
  () => props.messages[props.messages.length - 1]?.agentSteps?.length,
  async () => {
    if (props.isStreaming) {
      await nextTick()
      scrollToBottom()
    }
  }
)

onBeforeUnmount(() => {
  stopSettleObserver()
})

function handleCopy(content: string) {
  emit('copy', content)
}

function handleRegenerate(messageId: string) {
  emit('regenerate', messageId)
}
</script>

<template>
  <ScrollArea ref="scrollAreaRef" class="flex-1">
    <div ref="contentRef" class="min-h-full">
      <!-- Empty State removed -->
      <div
        v-if="messages.length === 0"
        class="flex flex-col items-center justify-center py-10"
      >
      </div>

      <!-- Messages -->
      <div v-else class="divide-y">
        <MessageItem
          v-for="(message, index) in messages"
          :key="message.id"
          :id="message.id"
          :role="message.role"
          :content="message.content"
          :assistant-label="assistantLabel"
          :assistant-avatar-svg="assistantAvatarSvg"
          :thinking="message.thinking"
          :thinking-started-at="message.thinkingStartedAt"
          :thinking-finished-at="message.thinkingFinishedAt"
          :agent-steps="message.agentSteps"
          :error="message.error"
          :images="message.images"
          :attachments="message.attachments"
          :is-streaming="isStreaming && index === messages.length - 1 && message.role === 'assistant'"
          @copy="handleCopy"
          @regenerate="handleRegenerate"
        />
      </div>
    </div>
  </ScrollArea>
</template>
