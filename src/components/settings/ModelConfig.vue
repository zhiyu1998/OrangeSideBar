<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { RotateCcw, RefreshCw, Sliders, Sparkles, ExternalLink, AlertTriangle, CheckCircle2 } from 'lucide-vue-next'
import { useSettingsStore } from '@/stores/settings'
import { llmFactory } from '@/lib/llm/factory'
import {
  isCatalogStale,
  loadModelsDevCatalog,
  subscribeModelsDevCatalog,
  syncModelsDevCatalog,
  type ModelsDevCatalog,
} from '@/lib/llm/modelsDevCatalog'
import {
  formatCompactTokens,
  formatTokenCount,
  resolveModelLimits,
} from '@/lib/llm/modelLimits'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Slider } from '@/components/ui/slider'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { ModelInfo } from '@/lib/llm/types'
import type { ProviderId } from '@/types/provider'
import { getAppLocale, t } from '@/locales'

const settingsStore = useSettingsStore()

const params = computed(() => settingsStore.modelParameters)
const defaultModel = computed(() => settingsStore.defaultModel)
const defaultModelProviderId = computed(() => settingsStore.defaultModelProviderId)

const MAX_TOKENS_LIMIT = 10000000

// Model fetching state
const isLoadingModels = ref(false)
const modelsByProvider = ref<Record<string, ModelInfo[]>>({})

// models.dev catalog state
const catalog = ref<ModelsDevCatalog | null>(null)
const isSyncingCatalog = ref(false)
const catalogSyncError = ref<string | null>(null)
let unsubscribeCatalog: (() => void) | null = null

const autoAdapt = computed(() => settingsStore.autoAdaptModelLimits)

const currentModelInfo = computed<ModelInfo | null>(() => {
  if (!defaultModel.value) return null
  if (defaultModelProviderId.value) {
    const providerList =
      modelsByProvider.value[defaultModelProviderId.value] ||
      settingsStore.getProviderModels(defaultModelProviderId.value)
    const hit = providerList.find((model) => model.id === defaultModel.value)
    if (hit) return hit
  }
  return settingsStore.allCachedModels.find((model) => model.id === defaultModel.value) ?? null
})

const resolvedLimits = computed(() => {
  const providerId = defaultModelProviderId.value
  const providerConfig = providerId ? settingsStore.getProviderConfig(providerId) : undefined
  const apiSpec = providerId ? settingsStore.getProviderApiSpec(providerId) : undefined

  return resolveModelLimits({
    modelId: defaultModel.value,
    providerId,
    baseUrl: providerConfig?.baseUrl,
    apiSpec,
    modelInfo: currentModelInfo.value,
    catalog: catalog.value,
  })
})

const manualExceedsOutput = computed(() => {
  return !autoAdapt.value && !!resolvedLimits.value.output && params.value.maxTokens > resolvedLimits.value.output
})

const effectiveDisplayedMaxTokens = computed(() => {
  if (autoAdapt.value && resolvedLimits.value.output) {
    return resolvedLimits.value.output
  }
  return params.value.maxTokens
})

const catalogSyncedTimeLabel = computed(() => {
  if (!catalog.value?.fetchedAt) return ''
  return new Intl.DateTimeFormat(getAppLocale(), {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(catalog.value.fetchedAt))
})

interface ParamConfig {
  key: keyof typeof params.value
  labelKey: string
  descriptionKey: string
  min: number
  max: number
  step: number
  useSlider: boolean
}

interface MaxTokensPreset {
  label: string
  value: number
  descriptionKey: string
}

const maxTokensPresets: MaxTokensPreset[] = [
  { label: '1k', value: 1000, descriptionKey: 'settings.modelConfig.preset1k' },
  { label: '2k', value: 2000, descriptionKey: 'settings.modelConfig.preset2k' },
  { label: '4k', value: 4000, descriptionKey: 'settings.modelConfig.preset4k' },
  { label: '8k', value: 8000, descriptionKey: 'settings.modelConfig.preset8k' },
  { label: '16k', value: 16000, descriptionKey: 'settings.modelConfig.preset16k' },
  { label: '32k', value: 32000, descriptionKey: 'settings.modelConfig.preset32k' },
  { label: '64k', value: 64000, descriptionKey: 'settings.modelConfig.preset64k' },
  { label: '128k', value: 128000, descriptionKey: 'settings.modelConfig.preset128k' },
  { label: '200k', value: 200000, descriptionKey: 'settings.modelConfig.preset200k' },
  { label: '1M', value: 1000000, descriptionKey: 'settings.modelConfig.preset1M' },
  { label: '10M', value: 10000000, descriptionKey: 'settings.modelConfig.preset10M' },
]

const paramConfigs: ParamConfig[] = [
  {
    key: 'temperature',
    labelKey: 'settings.modelConfig.temperature',
    descriptionKey: 'settings.modelConfig.temperatureDesc',
    min: 0, max: 2, step: 0.1, useSlider: true,
  },
  {
    key: 'topP',
    labelKey: 'settings.modelConfig.topP',
    descriptionKey: 'settings.modelConfig.topPDesc',
    min: 0, max: 1, step: 0.05, useSlider: true,
  },
  {
    key: 'maxTokens',
    labelKey: 'settings.modelConfig.maxTokens',
    descriptionKey: 'settings.modelConfig.maxTokensDesc',
    min: 1, max: MAX_TOKENS_LIMIT, step: 1, useSlider: false,
  },
]

function getProviderDisplayName(providerId: ProviderId): string {
  return settingsStore.getProviderName(providerId)
}

const selectedMaxTokensPreset = computed(() => {
  const currentPreset = maxTokensPresets.find((preset) => preset.value === params.value.maxTokens)
  return currentPreset ? String(currentPreset.value) : 'custom'
})

const selectedMaxTokensLabel = computed(() => {
  return maxTokensPresets.find((preset) => preset.value === params.value.maxTokens)?.label || t('settings.modelConfig.customLabel')
})

function updateParam(key: keyof typeof params.value, value: number) {
  const config = paramConfigs.find((item) => item.key === key)
  if (!config || !Number.isFinite(value)) return

  const clampedValue = Math.min(config.max, Math.max(config.min, value))
  settingsStore.updateModelParameters({ [key]: clampedValue })
}

function selectMaxTokensPreset(value: string | number | bigint | Record<string, unknown> | null) {
  if (typeof value !== 'string' || value === 'custom') return

  updateParam('maxTokens', Number(value))
}

function resetParams() {
  settingsStore.resetModelParameters()
}

function applyModelOutputLimit() {
  if (resolvedLimits.value.output) {
    updateParam('maxTokens', resolvedLimits.value.output)
  }
}

async function syncCatalog(force = false) {
  if (isSyncingCatalog.value) return
  isSyncingCatalog.value = true
  catalogSyncError.value = null
  try {
    const result = await syncModelsDevCatalog({ force })
    catalog.value = result.catalog
  } catch (error) {
    catalogSyncError.value = error instanceof Error ? error.message : String(error)
  } finally {
    isSyncingCatalog.value = false
  }
}

function selectModel(value: string | number | bigint | Record<string, unknown> | null) {
  if (typeof value !== 'string') return

  const [providerId, modelId] = value.split('::')
  if (!providerId || !modelId) return

  settingsStore.setDefaultModel(modelId, providerId as ProviderId)
}

const defaultModelSelectionValue = computed(() => {
  if (!defaultModel.value || !defaultModelProviderId.value) return ''
  return `${defaultModelProviderId.value}::${defaultModel.value}`
})

async function fetchModels() {
  isLoadingModels.value = true
  const grouped: Record<string, ModelInfo[]> = {}

  try {
    const enabledProviders = settingsStore.enabledProviders
    for (const providerId of enabledProviders) {
      const config = settingsStore.getProviderConfig(providerId)
      const manualModels = settingsStore.manualModels[providerId] || []

      if (config.apiKey) {
        try {
          llmFactory.configureProvider(providerId, {
            apiKey: settingsStore.getApiKey(providerId),
            baseUrl: config.baseUrl,
          }, settingsStore.getProviderApiSpec(providerId))
          const provider = llmFactory.getProvider(providerId)
          if (provider) {
            const models = await provider.getModels()
            settingsStore.setProviderModels(providerId, models)
          }
        } catch (error) {
          console.error(error)
        }
      }

      const combinedModels = settingsStore.getProviderModels(providerId)
      if (combinedModels.length > 0 || manualModels.length > 0) {
        grouped[providerId] = combinedModels
      }
    }
    modelsByProvider.value = grouped
  } finally {
    isLoadingModels.value = false
  }
}

onMounted(async () => {
  fetchModels()
  unsubscribeCatalog = subscribeModelsDevCatalog((next) => {
    catalog.value = next
  })
  const loaded = await loadModelsDevCatalog()
  catalog.value = loaded
  if (!loaded || isCatalogStale(loaded)) {
    void syncCatalog(false)
  }
})

onBeforeUnmount(() => {
  unsubscribeCatalog?.()
  unsubscribeCatalog = null
})
</script>

<template>
  <div class="space-y-6">
    <!-- Default Model Section -->
    <section class="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
      <div class="space-y-1.5">
        <h3 class="text-sm font-semibold tracking-tight">{{ $t('settings.modelConfig.activeEngine') }}</h3>
        <p class="text-xs text-muted-foreground leading-relaxed">
          {{ $t('settings.modelConfig.activeEngineDesc') }}
        </p>
        <Button
          variant="outline"
          size="sm"
          class="h-7 text-[11px]"
          :disabled="isLoadingModels"
          @click="fetchModels"
        >
          <RefreshCw :class="['mr-1 h-3 w-3', isLoadingModels ? 'animate-spin' : '']" />
          {{ $t('settings.modelConfig.updateModelList') }}
        </Button>
      </div>

      <div class="lg:col-span-2">
        <div class="bg-muted/20 border rounded-xl p-4 flex flex-col gap-4">
          <div class="space-y-3">
            <div class="flex items-center justify-between">
              <Label class="text-xs font-semibold">{{ $t('settings.modelConfig.globalDefaultModel') }}</Label>
              <Badge variant="secondary" class="text-[10px]">{{ $t('settings.modelConfig.autoSynced') }}</Badge>
            </div>

            <Select :model-value="defaultModelSelectionValue" @update:model-value="selectModel">
              <SelectTrigger class="h-9 text-xs bg-background/60 border-muted">
                <SelectValue :placeholder="$t('settings.modelConfig.selectModel')" />
              </SelectTrigger>
              <SelectContent>
                <template v-if="Object.keys(modelsByProvider).length > 0">
                  <SelectGroup v-for="(models, providerId) in modelsByProvider" :key="providerId">
                    <SelectLabel class="text-[10px] uppercase text-muted-foreground">{{ getProviderDisplayName(providerId as ProviderId) }}</SelectLabel>
                    <SelectItem
                      v-for="model in models"
                      :key="`${model.providerId}:${model.id}`"
                      :value="`${model.providerId}::${model.id}`"
                    >
                      <div class="flex items-center gap-2">
                        <span class="text-xs">{{ model.name }}</span>
                        <Badge v-if="model.supportsVision" variant="secondary" class="text-[9px] h-4 px-1">{{ $t('common.vision') }}</Badge>
                        <Badge v-if="model.isThinkingModel" variant="outline" class="text-[9px] h-4 px-1">{{ $t('common.thinking') }}</Badge>
                      </div>
                    </SelectItem>
                  </SelectGroup>
                </template>
                <template v-else>
                  <div class="px-3 py-2 text-xs text-muted-foreground">
                    {{ $t('settings.modelConfig.noModels') }}
                  </div>
                </template>
              </SelectContent>
            </Select>
            <p class="text-[11px] text-muted-foreground">{{ $t('settings.modelConfig.checkProvidersHint') }}</p>
          </div>
        </div>
      </div>
    </section>

    <!-- Parameters Section -->
    <section class="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start border-t pt-6">
      <div class="space-y-2">
        <div class="flex items-center gap-2">
          <Sliders class="h-4 w-4 text-orange-500" />
          <h3 class="text-sm font-semibold tracking-tight">{{ $t('settings.modelConfig.fineTuning') }}</h3>
        </div>
        <p class="text-xs text-muted-foreground leading-relaxed">
          {{ $t('settings.modelConfig.fineTuningDesc') }}
        </p>
        <Button variant="ghost" size="sm" class="h-7 text-[11px] text-muted-foreground" @click="resetParams">
          <RotateCcw class="mr-1 h-3 w-3" />
          {{ $t('settings.modelConfig.resetDefaults') }}
        </Button>
      </div>
      
      <div class="lg:col-span-2 space-y-3">
        <div class="bg-muted/20 border rounded-xl p-4 space-y-5">
          <div
            v-for="config in paramConfigs"
            :key="config.key"
            class="space-y-3"
          >
            <!-- Adaptive model limits panel placed right before maxTokens -->
            <div
              v-if="config.key === 'maxTokens'"
              class="rounded-lg border bg-background/50 p-3.5 space-y-3"
            >
              <div class="flex items-start justify-between gap-4">
                <div class="space-y-0.5">
                  <div class="flex items-center gap-1.5">
                    <Sparkles class="h-3.5 w-3.5 text-orange-500" />
                    <Label for="autoAdaptLimits" class="text-xs font-semibold">
                      {{ $t('settings.modelConfig.autoAdaptLimits') }}
                    </Label>
                  </div>
                  <p class="text-[11px] text-muted-foreground leading-relaxed">
                    {{ $t('settings.modelConfig.autoAdaptLimitsDesc') }}
                  </p>
                </div>
                <Switch
                  id="autoAdaptLimits"
                  :model-value="autoAdapt"
                  @update:model-value="(val) => settingsStore.setAutoAdaptModelLimits(Boolean(val))"
                />
              </div>

              <!-- Current model context / output preview -->
              <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/60">
                <div class="flex flex-wrap items-center gap-2 text-[11px]">
                  <div class="inline-flex items-center gap-1.5 rounded-md bg-muted/60 px-2 py-1">
                    <span class="text-muted-foreground">{{ $t('settings.modelConfig.modelContext') }}:</span>
                    <span class="font-semibold tabular-nums">
                      {{
                        resolvedLimits.context
                          ? `${formatCompactTokens(resolvedLimits.context)} (${formatTokenCount(resolvedLimits.context)})`
                          : $t('settings.modelConfig.limitUnknown')
                      }}
                    </span>
                  </div>
                  <div class="inline-flex items-center gap-1.5 rounded-md bg-muted/60 px-2 py-1">
                    <span class="text-muted-foreground">{{ $t('settings.modelConfig.modelOutput') }}:</span>
                    <span class="font-semibold tabular-nums">
                      {{
                        resolvedLimits.output
                          ? `${formatCompactTokens(resolvedLimits.output)} (${formatTokenCount(resolvedLimits.output)})`
                          : $t('settings.modelConfig.limitUnknown')
                      }}
                    </span>
                  </div>
                </div>

                <div class="flex items-center gap-1.5">
                  <Badge
                    v-if="resolvedLimits.source === 'models.dev' && resolvedLimits.matchedProvider && resolvedLimits.matchedModelId"
                    variant="secondary"
                    class="text-[10px] gap-1 max-w-[240px]"
                    :title="`${resolvedLimits.matchedProvider}/${resolvedLimits.matchedModelId}`"
                  >
                    <CheckCircle2 class="h-3 w-3 text-emerald-500 shrink-0" />
                    <span class="truncate">
                      {{ $t('settings.modelConfig.limitSourceModelsDev', { target: `${resolvedLimits.matchedProvider}/${resolvedLimits.matchedModelId}` }) }}
                    </span>
                  </Badge>
                  <Badge
                    v-else-if="resolvedLimits.source === 'provider_api'"
                    variant="secondary"
                    class="text-[10px] gap-1"
                  >
                    <CheckCircle2 class="h-3 w-3 text-emerald-500 shrink-0" />
                    <span>{{ $t('settings.modelConfig.limitSourceProviderApi') }}</span>
                  </Badge>
                  <span v-else class="text-[11px] text-muted-foreground">
                    {{ $t('settings.modelConfig.limitUnmatchedHint') }}
                  </span>
                </div>
              </div>

              <!-- models.dev sync status bar -->
              <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/60 text-[11px]">
                <div class="flex flex-wrap items-center gap-2 text-muted-foreground">
                  <span v-if="isSyncingCatalog">{{ $t('settings.modelConfig.catalogSyncing') }}</span>
                  <span v-else-if="catalogSyncError" class="text-destructive">
                    {{ $t('settings.modelConfig.catalogSyncFailed', { error: catalogSyncError }) }}
                  </span>
                  <span v-else-if="catalog">
                    {{
                      $t('settings.modelConfig.catalogSyncedSummary', {
                        count: catalog.modelCount.toLocaleString(),
                        time: catalogSyncedTimeLabel,
                      })
                    }}
                  </span>
                  <span v-else>{{ $t('settings.modelConfig.catalogNotSynced') }}</span>

                  <a
                    href="https://models.dev/"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="inline-flex items-center gap-0.5 text-primary hover:underline"
                  >
                    <span>models.dev</span>
                    <ExternalLink class="h-2.5 w-2.5" />
                  </a>
                </div>

                <Button
                  variant="outline"
                  size="sm"
                  class="h-6 px-2 text-[11px]"
                  :disabled="isSyncingCatalog"
                  @click="syncCatalog(true)"
                >
                  <RefreshCw :class="['mr-1 h-3 w-3', isSyncingCatalog ? 'animate-spin' : '']" />
                  {{ $t('settings.modelConfig.catalogSyncNow') }}
                </Button>
              </div>
            </div>

            <div class="flex items-center justify-between gap-4">
              <div class="space-y-0.5">
                <Label :for="config.key" class="text-xs font-semibold">
                  {{ config.key === 'maxTokens' && autoAdapt ? $t('settings.modelConfig.fallbackMaxTokens') : $t(config.labelKey) }}
                </Label>
                <p class="text-[11px] text-muted-foreground pr-4">
                  {{ config.key === 'maxTokens' && autoAdapt ? $t('settings.modelConfig.fallbackMaxTokensDesc') : $t(config.descriptionKey) }}
                </p>
              </div>
              <div class="flex items-center gap-1.5">
                <Badge
                  v-if="config.key === 'maxTokens' && autoAdapt && resolvedLimits.output"
                  variant="secondary"
                  class="text-[10px]"
                >
                  {{ $t('settings.modelConfig.limitActive') }}
                </Badge>
                <div class="bg-background/80 border rounded px-2 py-0.5 min-w-[2.75rem] text-center">
                  <span class="text-xs font-semibold tabular-nums">
                    {{ config.key === 'maxTokens' ? effectiveDisplayedMaxTokens.toLocaleString() : params[config.key] }}
                  </span>
                </div>
              </div>
            </div>

            <template v-if="config.useSlider">
              <Slider
                :id="config.key"
                :model-value="[params[config.key]]"
                :min="config.min"
                :max="config.max"
                :step="config.step"
                class="w-full"
                @update:model-value="(v) => v && updateParam(config.key, v[0])"
              />
            </template>
            <template v-else>
              <div v-if="config.key === 'maxTokens'" class="space-y-2.5">
                <div class="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_10rem] gap-2.5">
                  <Input
                    :id="config.key"
                    type="number"
                    :model-value="params[config.key]"
                    :min="config.min"
                    :max="config.max"
                    :step="config.step"
                    class="h-8 text-xs bg-background/60"
                    @update:model-value="(val) => updateParam(config.key, Number(val))"
                  />
                  <Select :model-value="selectedMaxTokensPreset" @update:model-value="selectMaxTokensPreset">
                    <SelectTrigger class="h-8 text-xs w-full min-w-0 bg-background/60 border-muted">
                      <SelectValue as-child :placeholder="$t('settings.modelConfig.quickPickPlaceholder')">
                        <span class="truncate">{{ selectedMaxTokensLabel }}</span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent position="item-aligned" class="max-h-80 w-80 max-w-[calc(100vw-2rem)]">
                      <SelectGroup>
                        <SelectLabel class="text-[10px] uppercase text-muted-foreground">{{ $t('settings.modelConfig.quickPick') }}</SelectLabel>
                        <SelectItem value="custom" disabled>
                          {{ $t('settings.modelConfig.customValue') }}
                        </SelectItem>
                        <SelectItem
                          v-for="preset in maxTokensPresets"
                          :key="preset.value"
                          :value="String(preset.value)"
                        >
                          <div class="flex flex-col gap-0.5 py-1">
                            <div class="flex items-center gap-2">
                              <span class="text-xs font-semibold tabular-nums">{{ preset.label }}</span>
                              <span class="text-[10px] text-muted-foreground tabular-nums">{{ $t('settings.modelConfig.tokens', { n: preset.value.toLocaleString() }) }}</span>
                            </div>
                            <span class="text-[10px] text-muted-foreground">{{ $t(preset.descriptionKey) }}</span>
                          </div>
                        </SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
                <div
                  v-if="manualExceedsOutput && resolvedLimits.output"
                  class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300"
                >
                  <div class="flex items-center gap-1.5">
                    <AlertTriangle class="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {{
                        $t('settings.modelConfig.manualExceedsOutputWarning', {
                          limit: formatTokenCount(resolvedLimits.output),
                        })
                      }}
                    </span>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    class="h-6 px-2 text-[11px] border-amber-500/40 hover:bg-amber-500/20"
                    @click="applyModelOutputLimit"
                  >
                    {{
                      $t('settings.modelConfig.applyModelOutputLimit', {
                        limit: formatCompactTokens(resolvedLimits.output),
                      })
                    }}
                  </Button>
                </div>
              </div>
              <Input
                v-else
                :id="config.key"
                type="number"
                :model-value="params[config.key]"
                :min="config.min"
                :max="config.max"
                :step="config.step"
                class="h-8 text-xs bg-background/60"
                @update:model-value="(val) => updateParam(config.key, Number(val))"
              />
            </template>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
