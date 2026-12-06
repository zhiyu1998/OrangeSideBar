/**
 * Model Limits Resolution, Input Token Estimation & Runtime Error Self-Healing
 */

import type { ApiSpec, ProviderId } from '@/types/provider'
import type { ChatMessage, ModelInfo, ToolDefinition } from './types'
import { findModelInCatalog, type ModelsDevCatalog } from './modelsDevCatalog'

export interface ResolvedModelLimits {
  context?: number
  output?: number
  source: 'provider_api' | 'models.dev' | 'fallback'
  matchedProvider?: string
  matchedModelId?: string
}

const runtimeOutputCaps = new Map<string, number>()

function getRuntimeCapKey(providerId: string | null | undefined, modelId: string): string {
  return `${providerId || 'default'}::${modelId.trim().toLowerCase()}`
}

/**
 * Record a runtime-discovered output cap from a provider 400 error (keeps the tightest cap).
 */
export function recordRuntimeOutputCap(
  providerId: string | null | undefined,
  modelId: string,
  cap: number
): void {
  if (!modelId.trim() || !Number.isFinite(cap) || cap < 1) return
  const normalizedCap = Math.floor(cap)
  const key = getRuntimeCapKey(providerId, modelId)
  const existing = runtimeOutputCaps.get(key)
  if (existing === undefined || normalizedCap < existing) {
    runtimeOutputCaps.set(key, normalizedCap)
  }
}

export function getRuntimeOutputCap(
  providerId: string | null | undefined,
  modelId: string
): number | undefined {
  if (!modelId.trim()) return undefined
  return runtimeOutputCaps.get(getRuntimeCapKey(providerId, modelId))
}

/**
 * Resolve effective context & output limits by merging provider `/models` metadata and models.dev.
 */
export function resolveModelLimits(options: {
  modelId: string
  providerId?: ProviderId | null
  baseUrl?: string
  apiSpec?: ApiSpec
  modelInfo?: Pick<ModelInfo, 'contextLength' | 'maxOutputTokens'> | null
  catalog: ModelsDevCatalog | null
}): ResolvedModelLimits {
  const modelsDevMatch = options.catalog
    ? findModelInCatalog(options.catalog, {
        modelId: options.modelId,
        providerId: options.providerId,
        baseUrl: options.baseUrl,
        apiSpec: options.apiSpec,
      })
    : null

  const providerContext =
    typeof options.modelInfo?.contextLength === 'number' && options.modelInfo.contextLength > 0
      ? Math.floor(options.modelInfo.contextLength)
      : undefined
  const providerOutput =
    typeof options.modelInfo?.maxOutputTokens === 'number' && options.modelInfo.maxOutputTokens > 0
      ? Math.floor(options.modelInfo.maxOutputTokens)
      : undefined

  const context = providerContext ?? modelsDevMatch?.context
  const output = providerOutput ?? modelsDevMatch?.output

  let source: ResolvedModelLimits['source'] = 'fallback'
  if (providerOutput !== undefined || (providerContext !== undefined && !modelsDevMatch)) {
    source = 'provider_api'
  } else if (modelsDevMatch && (modelsDevMatch.context || modelsDevMatch.output)) {
    source = 'models.dev'
  }

  return {
    ...(context !== undefined ? { context } : {}),
    ...(output !== undefined ? { output } : {}),
    source,
    ...(modelsDevMatch
      ? {
          matchedProvider: modelsDevMatch.matchedProvider,
          matchedModelId: modelsDevMatch.matchedModelId,
        }
      : {}),
  }
}

const CJK_CHAR_REGEX = /[\u3000-\u9fff\uac00-\ud7af\uf900-\ufaff]/g

/**
 * Estimate token count for a text string (conservative over-estimate for safety).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  const cjkMatches = text.match(CJK_CHAR_REGEX)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const otherCount = Math.max(0, text.length - cjkCount)
  return Math.ceil(cjkCount * 1.5 + otherCount * 0.3)
}

/**
 * Estimate total input tokens across messages, system prompt, and tool definitions.
 */
export function estimateInputTokens(
  messages: ChatMessage[],
  systemPrompt?: string,
  tools?: ToolDefinition[]
): number {
  let raw = 0

  if (systemPrompt) {
    raw += estimateTextTokens(systemPrompt) + 8
  }

  for (const msg of messages) {
    raw += 8
    if (typeof msg.content === 'string') {
      raw += estimateTextTokens(msg.content)
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === 'text') {
          raw += estimateTextTokens(part.text)
        } else if (part.type === 'image') {
          raw += 1024
        }
      }
    }

    if (msg.toolCalls && msg.toolCalls.length > 0) {
      for (const tc of msg.toolCalls) {
        raw += estimateTextTokens(tc.name) + estimateTextTokens(tc.arguments) + 8
      }
    }
  }

  if (tools && tools.length > 0) {
    try {
      raw += estimateTextTokens(JSON.stringify(tools))
    } catch {
      raw += tools.length * 120
    }
  }

  return Math.ceil(raw * 1.1) + 256
}

/**
 * Compute effective maxTokens for an LLM request.
 */
export function computeEffectiveMaxTokens(options: {
  userMaxTokens: number
  autoAdapt: boolean
  limits: ResolvedModelLimits | null
  estimatedInputTokens?: number
  runtimeCap?: number
}): number {
  const fallback = Math.max(1, Math.floor(options.userMaxTokens || 4096))
  if (!options.autoAdapt) {
    return fallback
  }

  const limits = options.limits
  let target = limits?.output && limits.output > 0 ? limits.output : fallback

  if (limits?.context && limits.context > 0) {
    const inputEst = Math.max(0, Math.floor(options.estimatedInputTokens ?? 0))
    let remaining = Math.max(1, limits.context - inputEst)

    // For models where reported output === context, never send max_tokens === context
    if (limits.output && limits.output >= limits.context && inputEst === 0) {
      const reserve = Math.min(4096, Math.floor(limits.context * 0.1))
      remaining = Math.max(1, limits.context - reserve)
    }

    target = Math.min(target, remaining)
  }

  if (options.runtimeCap && options.runtimeCap > 0) {
    target = Math.min(target, options.runtimeCap)
  }

  return Math.max(1, Math.floor(target))
}

/**
 * Parse an allowed max_tokens upper bound from a provider 400 error message.
 */
export function parseMaxTokensLimitFromError(errorMessage: string): number | null {
  if (!errorMessage) return null

  const rangeStrict =
    /valid range of (?:max_tokens|max_output_tokens|max_completion_tokens) is \[\s*\d+\s*,\s*(\d+)\s*\]/i.exec(
      errorMessage
    )
  if (rangeStrict?.[1]) {
    const val = Number(rangeStrict[1])
    if (Number.isFinite(val) && val >= 1) return Math.floor(val)
  }

  const rangeGeneric =
    /(?:max_tokens|max_output_tokens|max_completion_tokens)[^\n]{0,80}\[\s*\d+\s*,\s*(\d+)\s*\]/i.exec(
      errorMessage
    )
  if (rangeGeneric?.[1]) {
    const val = Number(rangeGeneric[1])
    if (Number.isFinite(val) && val >= 1) return Math.floor(val)
  }

  const upperBound =
    /(?:max_tokens|max_output_tokens|max_completion_tokens)[^\n]{0,60}(?:<=|less than or equal to|must not exceed|cannot exceed|at most|maximum(?: value)?(?: is|:)?|max(?:imum)? allowed(?: is|:)?)\s*(\d+)/i.exec(
      errorMessage
    )
  if (upperBound?.[1]) {
    const val = Number(upperBound[1])
    if (Number.isFinite(val) && val >= 1) return Math.floor(val)
  }

  const supportsAtMost = /supports at most (\d+) (?:output|completion) tokens/i.exec(errorMessage)
  if (supportsAtMost?.[1]) {
    const val = Number(supportsAtMost[1])
    if (Number.isFinite(val) && val >= 1) return Math.floor(val)
  }

  if (/(?:max_tokens|max_output_tokens|max_completion_tokens|completion|output)/i.test(errorMessage)) {
    const exceedsMax =
      /exceeds(?: the)? (?:model(?:'s)? )?(?:maximum|limit)[^\n]{0,40}(\d+)/i.exec(errorMessage)
    if (exceedsMax?.[1]) {
      const val = Number(exceedsMax[1])
      if (Number.isFinite(val) && val >= 1) return Math.floor(val)
    }
  }

  const contextOverflow =
    /maximum context length is (\d+) tokens[^\n]{0,120}\((\d+) in the messages/i.exec(
      errorMessage
    )
  if (contextOverflow?.[1] && contextOverflow?.[2]) {
    const ctx = Number(contextOverflow[1])
    const promptTokens = Number(contextOverflow[2])
    if (Number.isFinite(ctx) && Number.isFinite(promptTokens) && ctx > promptTokens) {
      return Math.max(1, Math.floor(ctx - promptTokens - 64))
    }
  }

  return null
}

/**
 * Compute adaptive character truncation budget for extracted web/PDF/subtitle/tab content.
 */
export function getAdaptiveContentCharBudget(
  kind: 'web' | 'pdf' | 'subtitles' | 'tab',
  contextTokens?: number
): number {
  const defaults: Record<'web' | 'pdf' | 'subtitles' | 'tab', number> = {
    web: 15000,
    pdf: 20000,
    subtitles: 20000,
    tab: 8000,
  }
  const defaultBudget = defaults[kind]

  if (!contextTokens || !Number.isFinite(contextTokens) || contextTokens <= 0) {
    return defaultBudget
  }

  if (contextTokens <= 16384) {
    return Math.max(4000, Math.min(defaultBudget, Math.floor(contextTokens * 1.2)))
  }

  if (contextTokens >= 64000) {
    if (kind === 'web') {
      return Math.min(100000, Math.max(15000, Math.floor(contextTokens * 0.6)))
    }
    if (kind === 'pdf' || kind === 'subtitles') {
      return Math.min(150000, Math.max(20000, Math.floor(contextTokens * 0.8)))
    }
    return Math.min(40000, Math.max(8000, Math.floor(contextTokens * 0.25)))
  }

  return defaultBudget
}

/**
 * Format exact token count with locale separators.
 */
export function formatTokenCount(n: number): string {
  return Math.floor(n).toLocaleString()
}

/**
 * Format compact token count for badges (e.g., 1048576 -> 1M, 393216 -> 384K, 128000 -> 128K).
 */
export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1048576 && n % 1048576 === 0) {
    return `${n / 1048576}M`
  }
  if (n >= 1000000 && n % 1000000 === 0) {
    return `${n / 1000000}M`
  }
  if (n >= 1024 && n % 1024 === 0) {
    return `${n / 1024}K`
  }
  if (n >= 1000 && n % 1000 === 0) {
    return `${n / 1000}K`
  }
  if (n >= 1000000) {
    return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`
  }
  if (n >= 1000) {
    return `${Math.round(n / 1000)}K`
  }
  return String(Math.floor(n))
}
