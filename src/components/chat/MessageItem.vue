<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watchEffect } from 'vue'
import { User, Bot, Copy, RotateCcw, ChevronDown, ChevronUp, Check, FileText } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import MarkdownRenderer from './MarkdownRenderer.vue'
import AgentStepsBlock from './AgentStepsBlock.vue'
import ProviderIcon from '@/components/ProviderIcon.vue'
import type { AgentStep, ChatAttachment } from '@/types/chat'
import { formatFileSize } from '@/lib/attachments'

interface Props {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  assistantLabel?: string
  assistantAvatarSvg?: string
  thinking?: string
  thinkingStartedAt?: number
  thinkingFinishedAt?: number
  agentSteps?: AgentStep[]
  error?: string
  images?: string[]
  attachments?: ChatAttachment[]
  isStreaming?: boolean
}

const props = defineProps<Props>()

const emit = defineEmits<{
  copy: [content: string]
  regenerate: [messageId: string]
}>()

const showThinking = ref(false)
const copied = ref(false)
const now = ref(Date.now())
const thinkingIconRef = ref<SVGSVGElement | null>(null)
let spinAnimation: Animation | null = null
let timer: number | null = null

const isUser = computed(() => props.role === 'user')
const hasThinking = computed(() => !!props.thinking && props.thinking.length > 0)
const isThinkingStreaming = computed(() => {
  return !!props.isStreaming && !!props.thinkingStartedAt && !props.thinkingFinishedAt
})

const isThinkingComplete = computed(() => {
  return !!props.thinking && !!props.thinkingFinishedAt
})

const thinkingPreview = computed(() => {
  if (!props.thinking) return ''

  const lines = props.thinking
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)

  return lines.slice(-5).join('\n')
})

const thinkingDisplay = computed(() => {
  return showThinking.value ? (props.thinking || '') : thinkingPreview.value
})

const shouldShowThinkingBody = computed(() => {
  return showThinking.value || isThinkingStreaming.value
})

const thinkingDurationSeconds = computed(() => {
  if (!props.thinkingStartedAt) return 0

  const end = props.thinkingFinishedAt || now.value
  return Math.max(0, (end - props.thinkingStartedAt) / 1000)
})

const formattedThinkingDuration = computed(() => {
  return `${thinkingDurationSeconds.value.toFixed(1)}s`
})

function copyContent() {
  emit('copy', props.content)
  copied.value = true
  setTimeout(() => {
    copied.value = false
  }, 2000)
}

function regenerate() {
  emit('regenerate', props.id)
}

function toggleThinking() {
  if (!isThinkingStreaming.value && !showThinking.value && isThinkingComplete.value) {
    showThinking.value = true
    return
  }
  showThinking.value = !showThinking.value
}

function startTimer() {
  if (timer !== null) return
  // 每 100ms 刷新一次，让秒数的小数位（toFixed(1)）实时滚动
  timer = window.setInterval(() => {
    now.value = Date.now()
  }, 100)
}

function stopTimer() {
  if (timer !== null) {
    window.clearInterval(timer)
    timer = null
  }
}

onMounted(() => {
  if (isThinkingStreaming.value) {
    startTimer()
  }
})

watchEffect(() => {
  if (isThinkingStreaming.value) {
    startTimer()
    showThinking.value = false
  } else {
    stopTimer()
  }
})

// 思考时图标持续旋转，停止时从当前角度平滑归位
watchEffect(() => {
  const el = thinkingIconRef.value
  if (!el) return

  if (isThinkingStreaming.value) {
    // 开始/继续持续旋转（linear infinite）
    if (!spinAnimation) {
      spinAnimation = el.animate(
        [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }],
        { duration: 2400, iterations: Infinity, easing: 'linear' },
      )
    }
    if (spinAnimation.playState !== 'running') {
      spinAnimation.play()
    }
  } else if (spinAnimation) {
    // 停止：读取当前旋转角度，以此为起点用 transition 缓慢归位
    const angle = (() => {
      try {
        const matrix = new DOMMatrix(getComputedStyle(el).transform)
        return Math.atan2(matrix.b, matrix.a) * (180 / Math.PI)
      } catch {
        return 0
      }
    })()

    spinAnimation.cancel()
    spinAnimation = null

    // 用一个新的短动画从当前角度回到 0，实现平滑归位
    el.animate(
      [
        { transform: `rotate(${angle}deg)`, offset: 0 },
        { transform: 'rotate(0deg)', offset: 1 },
      ],
      { duration: 900, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
    )
  }
})

watchEffect(() => {
  if (isThinkingComplete.value && !isThinkingStreaming.value) {
    showThinking.value = false
  }
})

onBeforeUnmount(() => {
  stopTimer()
  if (spinAnimation) {
    spinAnimation.cancel()
    spinAnimation = null
  }
})
</script>

<template>
  <div
    class="group flex gap-3 px-4 py-3"
    :class="[isUser ? 'bg-muted/30' : 'bg-background']"
  >
    <!-- Avatar -->
    <div
      class="flex-shrink-0 w-7 h-7 rounded-full flex items-center justify-center overflow-hidden"
      :class="[isUser ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground']"
    >
      <User v-if="isUser" class="w-4 h-4" />
      <div
        v-else-if="role === 'assistant' && assistantAvatarSvg"
        class="h-4 w-4 flex items-center justify-center"
      >
        <ProviderIcon :icon="assistantAvatarSvg" :alt="assistantLabel">
          <Bot class="w-4 h-4" />
        </ProviderIcon>
      </div>
      <Bot v-else class="w-4 h-4" />
    </div>

    <!-- Content -->
    <div class="flex-1 min-w-0 space-y-2">
      <!-- Role Label -->
      <div class="text-xs font-medium text-muted-foreground">
        {{ isUser ? $t('common.you') : role === 'assistant' ? (assistantLabel || $t('common.assistant')) : $t('common.system') }}
      </div>

      <!-- Images (for user messages) -->
      <div v-if="images && images.length > 0" class="flex flex-wrap gap-2 mb-2">
        <img
          v-for="(img, idx) in images"
          :key="idx"
          :src="img"
          class="max-w-[200px] max-h-[150px] rounded-md border object-cover"
          :alt="$t('common.uploadedImage')"
        >
      </div>

      <!-- File Attachments (for user messages) -->
      <div v-if="attachments && attachments.length > 0" class="flex flex-wrap gap-1.5 mb-2">
        <div
          v-for="att in attachments"
          :key="att.id"
          class="inline-flex items-center gap-1.5 max-w-full rounded-lg border border-border/70 bg-background/80 px-2.5 py-1 text-xs"
        >
          <FileText class="w-3.5 h-3.5 flex-shrink-0 text-primary" />
          <span class="max-w-[180px] truncate font-medium" :title="att.name">{{ att.name }}</span>
          <span class="flex-shrink-0 text-[11px] text-muted-foreground">{{ formatFileSize(att.size) }}</span>
          <span
            v-if="att.truncated"
            class="flex-shrink-0 rounded bg-amber-500/15 px-1 text-[10px] text-amber-600 dark:text-amber-400"
          >
            {{ $t('chat.attachments.truncated') }}
          </span>
        </div>
      </div>

      <!-- Thinking Process (for assistant with reasoning) -->
      <div v-if="hasThinking" class="mb-3">
        <div class="rounded-[22px] border border-slate-200/70 bg-[linear-gradient(180deg,rgba(250,251,255,0.94),rgba(245,247,252,0.90))] px-4 py-3 shadow-[0_10px_24px_rgba(148,163,184,0.10)] dark:border-slate-700/70 dark:bg-[linear-gradient(180deg,rgba(33,37,47,0.96),rgba(24,28,36,0.92))] dark:shadow-[0_12px_28px_rgba(2,6,23,0.35)]">
          <button
            class="flex w-full items-center gap-3 text-left"
            @click="toggleThinking"
          >
            <svg
              ref="thinkingIconRef"
              viewBox="0 0 1024 1024"
              class="thinking-icon h-5 w-5 flex-shrink-0 text-slate-500 dark:text-slate-300"
              aria-hidden="true"
            >
              <path d="M180.138667 180.138667C248.704 111.573333 378.24 121.813333 512 194.133333c133.717333-72.32 263.253333-82.56 331.818667-13.994666 68.565333 68.565333 58.325333 198.101333-13.994667 331.904 72.32 133.717333 82.56 263.253333 13.994667 331.818666-68.565333 68.565333-198.101333 58.325333-331.904-13.994666-133.717333 72.32-263.253333 82.56-331.818667 13.994666-68.565333-68.565333-58.325333-198.101333 13.994667-331.904-72.32-133.717333-82.56-263.253333-13.994667-331.818666z m596.181333 416.085333l-4.096 5.546667a844.16 844.16 0 0 1-79.189333 91.264 841.472 841.472 0 0 1-96.810667 83.285333c83.882667 36.266667 155.306667 39.210667 187.306667 7.210667 32-32 29.056-103.424-7.253334-187.306667zM391.338667 391.338667A740.608 740.608 0 0 0 293.205333 512c26.026667 40.277333 58.794667 81.365333 98.133334 120.661333 39.296 39.338667 80.384 72.106667 120.661333 98.133334a740.778667 740.778667 0 0 0 120.661333-98.133334 740.608 740.608 0 0 0 98.133334-120.661333 740.778667 740.778667 0 0 0-98.133334-120.661333A740.608 740.608 0 0 0 512 293.205333a740.778667 740.778667 0 0 0-120.661333 98.133334z m-143.658667 204.885333c-36.266667 84.096-39.168 155.349333-7.210667 187.306667 32 32 103.424 29.056 187.306667-7.253334a838.4 838.4 0 0 1-96.810667-83.242666 841.472 841.472 0 0 1-83.285333-96.810667z m348.544-348.544l5.546667 4.096c31.146667 23.296 61.781333 49.749333 91.264 79.189333a841.472 841.472 0 0 1 83.285333 96.810667c36.266667-83.882667 39.210667-155.306667 7.210667-187.306667-32-32-103.424-29.056-187.306667 7.253334zM426.666667 512a85.333333 85.333333 0 1 1 170.666666 0 85.333333 85.333333 0 0 1-170.666666 0zM240.469333 240.469333c-32 32-29.056 103.424 7.253334 187.306667a838.4 838.4 0 0 1 83.242666-96.810667 841.472 841.472 0 0 1 96.810667-83.285333c-83.882667-36.266667-155.306667-39.210667-187.306667-7.210667z" fill="currentColor" />
            </svg>

            <div class="min-w-0 flex-1 flex items-center justify-between gap-3">
              <div class="flex min-w-0 items-center gap-2">
                <span class="thinking-text-wrap relative inline-flex text-sm font-semibold">
                  <span class="relative z-10 inline-block">
                    <span
                      class="thinking-text-base"
                      :class="{ 'is-hidden': isThinkingStreaming }"
                    >{{ $t('chat.thinking') }}</span>
                    <span
                      class="thinking-text-shimmer"
                      :class="{ 'is-active': isThinkingStreaming }"
                      aria-hidden="true"
                    >{{ $t('chat.thinking') }}</span>
                  </span>
                </span>
                <span class="text-sm text-slate-400 dark:text-slate-400">({{ formattedThinkingDuration }})</span>
              </div>

              <component :is="showThinking ? ChevronUp : ChevronDown" class="h-4 w-4 flex-shrink-0 text-slate-400 dark:text-slate-400" />
            </div>
          </button>

          <div v-if="shouldShowThinkingBody" class="relative mt-3 overflow-hidden rounded-2xl bg-white/55 dark:bg-slate-900/35">
            <div v-if="showThinking" class="absolute inset-x-0 top-0 z-10 h-8 bg-gradient-to-b from-[#f4f6fb] via-[#f4f6fb]/70 to-transparent pointer-events-none dark:bg-gradient-to-b dark:from-[#1f2530] dark:via-[#1f2530]/75 dark:to-transparent" />
            <div class="absolute inset-x-0 bottom-0 z-10 h-8 bg-gradient-to-t from-[#f4f6fb] via-[#f4f6fb]/70 to-transparent pointer-events-none dark:bg-gradient-to-t dark:from-[#1f2530] dark:via-[#1f2530]/75 dark:to-transparent" />

            <div
              v-if="showThinking"
              class="max-h-56 overflow-hidden"
            >
              <ScrollArea class="h-56">
                <div class="px-4 py-3 text-sm leading-7 text-slate-600 whitespace-pre-wrap dark:text-slate-300">
                  {{ thinkingDisplay }}
                </div>
              </ScrollArea>
            </div>

            <div
              v-else
              class="h-32 overflow-hidden"
            >
              <div class="flex h-full items-end">
                <div class="px-4 py-3 text-sm leading-7 text-slate-600 whitespace-pre-wrap dark:text-slate-300">
                  {{ thinkingDisplay }}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Agent Steps (for browser automation turns) -->
      <AgentStepsBlock
        v-if="!isUser && agentSteps && agentSteps.length > 0"
        :steps="agentSteps"
        :is-streaming="isStreaming"
      />

      <!-- Message Content -->
      <div v-if="error" class="text-sm text-destructive">
        {{ error }}
      </div>
      <div v-else-if="isUser && content" class="text-sm whitespace-pre-wrap break-words">
        {{ content }}
      </div>
      <MarkdownRenderer v-else-if="!isUser" :content="content" :is-streaming="isStreaming" />

      <!-- Streaming Indicator -->
      <div v-if="isStreaming && !isUser" class="flex items-center gap-1 text-xs text-muted-foreground">
        <span class="inline-block w-1.5 h-1.5 bg-orange-500 rounded-full animate-pulse" />
        {{ $t('chat.generating') }}
      </div>

      <!-- Actions (shown on hover for assistant messages) -->
      <div
        v-if="!isUser && !isStreaming && content"
        class="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity"
      >
        <Button
          variant="ghost"
          size="sm"
          class="h-7 px-2 text-xs transition-all duration-200"
          :class="{ 'text-green-500 bg-green-500/10': copied }"
          @click="copyContent"
        >
          <component :is="copied ? Check : Copy" class="w-3 h-3 mr-1" />
          {{ copied ? $t('common.copied') : $t('common.copy') }}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          class="h-7 px-2 text-xs"
          @click="regenerate"
        >
          <RotateCcw class="w-3 h-3 mr-1" />
          {{ $t('common.regenerate') }}
        </Button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.thinking-text-base {
  color: #475569;
  transition: opacity 0.3s ease;
}

.dark .thinking-text-base {
  color: #e2e8f0;
}

.thinking-text-base.is-hidden {
  opacity: 0;
}

.thinking-text-shimmer {
  position: absolute;
  inset: 0;
  background-image: linear-gradient(
    100deg,
    #475569 25%,
    #475569 42%,
    #f8fafc 50%,
    #475569 58%,
    #475569 75%
  );
  background-size: 220% 100%;
  background-position: 100% 0;
  background-clip: text;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: thinking-text-shimmer 2.6s linear infinite;
  opacity: 0;
  transition: opacity 0.55s ease;
}

.thinking-text-shimmer.is-active {
  opacity: 1;
}

.thinking-icon {
  transform-origin: 50% 50%;
}

@keyframes thinking-text-shimmer {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -120% 0;
  }
}
</style>
