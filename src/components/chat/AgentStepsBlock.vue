<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  MousePointerClick,
  Plug,
  XCircle,
} from 'lucide-vue-next'
import type { AgentStep } from '@/types/chat'
import { t } from '@/locales'

interface Props {
  steps: AgentStep[]
  isStreaming?: boolean
}

const props = defineProps<Props>()

const isExpanded = ref(true)

const activeStep = computed(() =>
  props.steps.find((s) => s.status === 'running' || s.status === 'awaiting_confirmation')
)

const hasRunningStep = computed(() => !!activeStep.value)
const hasErrorOrRejected = computed(() =>
  props.steps.some((s) => s.status === 'error' || s.status === 'rejected')
)

const stepKindMode = computed<'mcp' | 'browser' | 'mixed'>(() => {
  let hasMcp = false
  let hasBrowser = false
  for (const step of props.steps) {
    if (step.kind === 'mcp') {
      hasMcp = true
    } else {
      hasBrowser = true
    }
  }
  if (hasMcp && hasBrowser) return 'mixed'
  return hasMcp ? 'mcp' : 'browser'
})

const blockTitle = computed(() => {
  const n = props.steps.length
  if (stepKindMode.value === 'mcp') return t('chat.mcp.stepsTitle', { n })
  if (stepKindMode.value === 'mixed') return t('chat.agent.stepsTitleMixed', { n })
  return t('chat.agent.stepsTitle', { n })
})

watch(
  () => props.isStreaming,
  (streaming) => {
    if (streaming) {
      isExpanded.value = true
    } else if (!hasErrorOrRejected.value) {
      isExpanded.value = false
    }
  },
  { immediate: true }
)

function getStepDisplayName(step: AgentStep): string {
  if (step.kind === 'mcp') {
    return step.displayToolName || step.toolName
  }
  const key = `chat.agent.tools.${step.toolName}`
  const translated = t(key)
  return translated === key ? step.toolName : translated
}

function formatArgValue(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.replace(/\s+/g, ' ').trim()
    return trimmed.length > 28 ? `"${trimmed.slice(0, 28)}..."` : `"${trimmed}"`
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  try {
    const json = JSON.stringify(value)
    return json.length > 28 ? `${json.slice(0, 25)}...` : json
  } catch {
    return String(value)
  }
}

function formatArgs(step: AgentStep): string {
  const args = step.args
  if (step.kind !== 'mcp') {
    const parts: string[] = []
    if (args.index !== undefined) parts.push(`#${String(args.index)}`)
    if (typeof args.text === 'string') {
      const snippet = args.text.length > 24 ? `${args.text.slice(0, 24)}...` : args.text
      parts.push(`"${snippet}"`)
    }
    if (typeof args.key === 'string') parts.push(args.key)
    if (typeof args.direction === 'string') parts.push(args.direction)
    if (typeof args.value_or_label === 'string') parts.push(`"${args.value_or_label}"`)
    if (typeof args.url === 'string') parts.push(args.url)
    if (typeof args.action === 'string') parts.push(args.action)
    if (args.ms !== undefined) parts.push(`${String(args.ms)}ms`)
    if (typeof args.request_id === 'string') parts.push(args.request_id)
    if (typeof args.method === 'string') parts.push(args.method.toUpperCase())
    if (typeof args.status_filter === 'string') parts.push(args.status_filter)
    if (typeof args.resource_type === 'string') parts.push(args.resource_type)
    if (typeof args.url_filter === 'string') {
      const snippet = args.url_filter.length > 28 ? `${args.url_filter.slice(0, 28)}...` : args.url_filter
      parts.push(`"${snippet}"`)
    }
    if (parts.length > 0) return parts.join(' · ')
  }

  const entries = Object.entries(args).filter(([, val]) => val !== undefined)
  if (entries.length === 0) return ''
  return entries
    .slice(0, 3)
    .map(([key, val]) => `${key}: ${formatArgValue(val)}`)
    .join(' · ')
}
</script>

<template>
  <div class="mb-3 rounded-xl border border-border/70 bg-muted/35 px-3 py-2 text-xs">
    <button
      type="button"
      class="flex w-full items-center justify-between gap-2 text-left"
      @click="isExpanded = !isExpanded"
    >
      <div class="flex min-w-0 items-center gap-2">
        <Loader2
          v-if="hasRunningStep && activeStep?.status === 'running'"
          class="h-3.5 w-3.5 flex-shrink-0 animate-spin text-primary"
        />
        <AlertTriangle
          v-else-if="activeStep?.status === 'awaiting_confirmation'"
          class="h-3.5 w-3.5 flex-shrink-0 text-amber-500"
        />
        <XCircle
          v-else-if="hasErrorOrRejected"
          class="h-3.5 w-3.5 flex-shrink-0 text-destructive"
        />
        <CheckCircle2
          v-else
          class="h-3.5 w-3.5 flex-shrink-0 text-emerald-500"
        />

        <Plug
          v-if="stepKindMode === 'mcp'"
          class="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground"
        />
        <MousePointerClick
          v-else
          class="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground"
        />
        <span class="truncate font-medium text-foreground">
          {{ blockTitle }}
        </span>
      </div>

      <component
        :is="isExpanded ? ChevronUp : ChevronDown"
        class="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground"
      />
    </button>

    <div v-if="isExpanded" class="mt-2 space-y-1.5 border-t border-border/50 pt-2">
      <div
        v-for="(step, idx) in steps"
        :key="step.id"
        class="flex items-start gap-2 rounded-lg px-2 py-1.5"
        :class="step.status === 'awaiting_confirmation' ? 'bg-amber-500/10' : 'bg-background/70'"
      >
        <div class="mt-0.5 flex-shrink-0">
          <Loader2 v-if="step.status === 'running'" class="h-3.5 w-3.5 animate-spin text-primary" />
          <AlertTriangle
            v-else-if="step.status === 'awaiting_confirmation'"
            class="h-3.5 w-3.5 text-amber-500"
          />
          <CheckCircle2 v-else-if="step.status === 'success'" class="h-3.5 w-3.5 text-emerald-500" />
          <Ban v-else-if="step.status === 'rejected'" class="h-3.5 w-3.5 text-amber-500" />
          <XCircle v-else class="h-3.5 w-3.5 text-destructive" />
        </div>

        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-[11px] font-medium text-muted-foreground">{{ idx + 1 }}.</span>
            <span
              v-if="step.kind === 'mcp' && step.serverName"
              class="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary"
            >
              <Plug class="h-2.5 w-2.5" />
              {{ step.serverName }}
            </span>
            <span class="font-medium text-foreground">{{ getStepDisplayName(step) }}</span>
            <span
              v-if="formatArgs(step)"
              class="truncate font-mono text-[11px] text-muted-foreground"
            >
              {{ formatArgs(step) }}
            </span>
          </div>
          <div
            v-if="step.summary"
            class="mt-0.5 line-clamp-2 text-[11px]"
            :class="step.status === 'error' ? 'text-destructive' : 'text-muted-foreground'"
          >
            {{ step.summary }}
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
