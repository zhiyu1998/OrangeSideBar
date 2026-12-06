<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  Dialog,
  DialogContent,
  DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  ChevronDown,
  ChevronRight,
  Globe,
  Plus,
  Trash2,
} from 'lucide-vue-next'
import type { McpServerConfig, McpServerDraft, McpTransport } from '@/types/mcp'
import {
  DEFAULT_MCP_TOOL_TIMEOUT_SEC,
  isValidMcpServerName,
  isValidMcpUrl,
  normalizeHeaders,
  parseMcpConfigJson,
  serializeMcpServerToJson,
} from '@/lib/mcp/config'
import { t } from '@/locales'

interface HeaderRow {
  key: string
  value: string
}

const props = defineProps<{
  open: boolean
  server?: McpServerConfig | null
  existingNames: string[]
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (e: 'save', payload: { mode: 'add' | 'edit'; id?: string; servers: McpServerDraft[] }): void
}>()

const isEditMode = computed(() => !!props.server)
const inputMode = ref<'form' | 'json'>('form')
const name = ref('')
const description = ref('')
const transport = ref<McpTransport>('http')
const url = ref('')
const headerRows = ref<HeaderRow[]>([])
const toolTimeoutInput = ref('')
const showAdvanced = ref(false)
const jsonText = ref('')
const errorMessage = ref('')

function headersToRows(headers?: Record<string, string>): HeaderRow[] {
  if (!headers) return []
  return Object.entries(headers).map(([key, value]) => ({ key, value }))
}

function rowsToHeaders(rows: HeaderRow[]): Record<string, string> | undefined {
  const map: Record<string, string> = {}
  for (const row of rows) {
    const key = row.key.trim()
    if (!key) continue
    map[key] = row.value
  }
  return normalizeHeaders(map)
}

function parsedTimeoutValue(): number | undefined {
  const trimmed = toolTimeoutInput.value.trim()
  if (!trimmed) return undefined
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num <= 0) return undefined
  return Math.round(num)
}

function buildCurrentDraft(): McpServerDraft {
  return {
    name: name.value.trim(),
    description: description.value.trim() || undefined,
    transport: transport.value,
    url: url.value.trim(),
    headers: rowsToHeaders(headerRows.value),
    toolTimeoutSec: parsedTimeoutValue(),
  }
}

function resetFromServer(server?: McpServerConfig | null) {
  errorMessage.value = ''
  inputMode.value = 'form'

  if (server) {
    name.value = server.name
    description.value = server.description || ''
    transport.value = server.transport
    url.value = server.url
    headerRows.value = headersToRows(server.headers)
    toolTimeoutInput.value =
      server.toolTimeoutSec && server.toolTimeoutSec !== DEFAULT_MCP_TOOL_TIMEOUT_SEC
        ? String(server.toolTimeoutSec)
        : ''
    showAdvanced.value = !!toolTimeoutInput.value
    jsonText.value = serializeMcpServerToJson({
      name: server.name,
      description: server.description,
      transport: server.transport,
      url: server.url,
      headers: server.headers,
      toolTimeoutSec: server.toolTimeoutSec,
    })
  } else {
    name.value = ''
    description.value = ''
    transport.value = 'http'
    url.value = ''
    headerRows.value = []
    toolTimeoutInput.value = ''
    showAdvanced.value = false
    jsonText.value = serializeMcpServerToJson({
      name: '',
      transport: 'http',
      url: '',
    })
  }
}

watch(
  () => [props.open, props.server] as const,
  ([open]) => {
    if (open) {
      resetFromServer(props.server)
    }
  },
  { immediate: true }
)

function formatParseError(
  errorCode: 'invalid_json' | 'empty' | 'stdio_unsupported' | 'invalid_url' | 'invalid_name',
  detail?: string
): string {
  switch (errorCode) {
    case 'stdio_unsupported':
      return t('settings.mcp.errors.stdioUnsupported')
    case 'invalid_url':
      return t('settings.mcp.errors.invalidUrl')
    case 'invalid_name':
      return t('settings.mcp.errors.invalidName')
    case 'empty':
      return t('settings.mcp.errors.emptyJson')
    case 'invalid_json':
    default:
      return detail
        ? t('settings.mcp.errors.invalidJsonDetail', { detail })
        : t('settings.mcp.errors.invalidJson')
  }
}

function switchMode(nextMode: 'form' | 'json') {
  if (nextMode === inputMode.value) return
  errorMessage.value = ''

  if (nextMode === 'json') {
    jsonText.value = serializeMcpServerToJson(buildCurrentDraft())
    inputMode.value = 'json'
    return
  }

  // Switching JSON -> Form: sync first entry back into form fields when valid
  const parsed = parseMcpConfigJson(jsonText.value)
  if (parsed.ok && parsed.servers.length > 0) {
    const first = parsed.servers[0]
    name.value = first.name
    if (first.description !== undefined) {
      description.value = first.description
    }
    transport.value = first.transport
    url.value = first.url
    headerRows.value = headersToRows(first.headers)
    if (first.toolTimeoutSec !== undefined) {
      toolTimeoutInput.value = String(first.toolTimeoutSec)
      showAdvanced.value = true
    }
  }
  inputMode.value = 'form'
}

function addHeaderRow() {
  headerRows.value = [...headerRows.value, { key: '', value: '' }]
}

function removeHeaderRow(index: number) {
  headerRows.value = headerRows.value.filter((_, idx) => idx !== index)
}

function isDuplicateName(candidateName: string): boolean {
  const lower = candidateName.trim().toLowerCase()
  const currentLower = props.server?.name.trim().toLowerCase()
  return props.existingNames.some((existing) => {
    const existingLower = existing.trim().toLowerCase()
    if (currentLower && existingLower === currentLower) return false
    return existingLower === lower
  })
}

function handleSubmit() {
  errorMessage.value = ''

  if (toolTimeoutInput.value.trim()) {
    const num = Number(toolTimeoutInput.value.trim())
    if (!Number.isFinite(num) || num <= 0) {
      errorMessage.value = t('settings.mcp.errors.invalidTimeout')
      return
    }
  }

  if (inputMode.value === 'form') {
    const trimmedName = name.value.trim()
    if (!trimmedName || !isValidMcpServerName(trimmedName)) {
      errorMessage.value = t('settings.mcp.errors.invalidName')
      return
    }
    if (isDuplicateName(trimmedName)) {
      errorMessage.value = t('settings.mcp.errors.duplicateName', { name: trimmedName })
      return
    }
    if (!isValidMcpUrl(url.value)) {
      errorMessage.value = t('settings.mcp.errors.invalidUrl')
      return
    }

    emit('save', {
      mode: isEditMode.value ? 'edit' : 'add',
      id: props.server?.id,
      servers: [buildCurrentDraft()],
    })
    emit('update:open', false)
    return
  }

  const parsed = parseMcpConfigJson(jsonText.value)
  if (!parsed.ok) {
    errorMessage.value = formatParseError(parsed.errorCode, parsed.detail)
    return
  }

  if (isEditMode.value && parsed.servers.length > 1) {
    errorMessage.value = t('settings.mcp.errors.editSingleOnly')
    return
  }

  const seenInBatch = new Set<string>()
  for (const srv of parsed.servers) {
    const lower = srv.name.toLowerCase()
    if (seenInBatch.has(lower) || isDuplicateName(srv.name)) {
      errorMessage.value = t('settings.mcp.errors.duplicateName', { name: srv.name })
      return
    }
    seenInBatch.add(lower)
  }

  const timeoutOverride = parsedTimeoutValue()
  const noteOverride = description.value.trim() || undefined
  const enriched = parsed.servers.map((srv) => ({
    ...srv,
    description: noteOverride ?? srv.description,
    toolTimeoutSec: timeoutOverride ?? srv.toolTimeoutSec,
  }))

  emit('save', {
    mode: isEditMode.value ? 'edit' : 'add',
    id: props.server?.id,
    servers: enriched,
  })
  emit('update:open', false)
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="sm:max-w-[540px] p-0 overflow-hidden border bg-background/95 backdrop-blur-2xl shadow-xl rounded-2xl">
      <!-- Top Header -->
      <div class="px-5 py-4 border-b border-border/60 flex items-center justify-between gap-3 pr-11">
        <div class="flex items-center gap-2.5 min-w-0">
          <div class="w-8 h-8 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center flex-shrink-0">
            <Globe class="h-4 w-4 text-primary" />
          </div>
          <h2 class="text-sm font-bold tracking-tight text-foreground truncate">
            {{ isEditMode ? $t('settings.mcp.dialog.editTitle') : $t('settings.mcp.dialog.addTitle') }}
          </h2>
        </div>

        <div class="flex items-center gap-2.5 flex-shrink-0">
          <span class="hidden sm:inline text-[11px] text-muted-foreground">
            {{ $t('settings.mcp.dialog.pasteJsonHint') }}
          </span>
          <div class="inline-flex items-center rounded-lg bg-muted/70 p-0.5 border border-border/50">
            <button
              type="button"
              class="px-2.5 py-1 rounded-md text-xs font-medium transition-colors"
              :class="inputMode === 'form'
                ? 'bg-background text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'"
              @click="switchMode('form')"
            >
              {{ $t('settings.mcp.dialog.modeForm') }}
            </button>
            <button
              type="button"
              class="px-2.5 py-1 rounded-md text-xs font-medium transition-colors"
              :class="inputMode === 'json'
                ? 'bg-background text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'"
              @click="switchMode('json')"
            >
              {{ $t('settings.mcp.dialog.modeJson') }}
            </button>
          </div>
        </div>
      </div>

      <!-- Body -->
      <div class="px-5 py-4 space-y-4 max-h-[68vh] overflow-y-auto">
        <!-- Form Mode -->
        <template v-if="inputMode === 'form'">
          <!-- Name -->
          <div class="grid grid-cols-[84px_1fr] items-start gap-3">
            <Label class="text-xs font-medium text-muted-foreground pt-2 text-right">
              {{ $t('settings.mcp.dialog.nameLabel') }}
            </Label>
            <div class="space-y-1">
              <Input
                v-model="name"
                :placeholder="$t('settings.mcp.dialog.namePlaceholder')"
                class="h-9 text-xs font-mono"
              />
              <p class="text-[11px] text-muted-foreground/80">
                {{ $t('settings.mcp.dialog.nameHint') }}
              </p>
            </div>
          </div>

          <!-- Description / Note -->
          <div class="grid grid-cols-[84px_1fr] items-start gap-3">
            <Label class="text-xs font-medium text-muted-foreground pt-2 text-right">
              {{ $t('settings.mcp.dialog.noteLabel') }}
            </Label>
            <div class="space-y-1">
              <Input
                v-model="description"
                :placeholder="$t('settings.mcp.dialog.notePlaceholder')"
                class="h-9 text-xs"
              />
              <p class="text-[11px] text-muted-foreground/80">
                {{ $t('settings.mcp.dialog.noteHint') }}
              </p>
            </div>
          </div>

          <!-- Transport -->
          <div class="grid grid-cols-[84px_1fr] items-start gap-3">
            <Label class="text-xs font-medium text-muted-foreground pt-1.5 text-right">
              {{ $t('settings.mcp.dialog.transportLabel') }}
            </Label>
            <div class="space-y-1.5">
              <div class="inline-flex items-center rounded-lg bg-muted/70 p-0.5 border border-border/50">
                <button
                  type="button"
                  disabled
                  class="px-3 py-1 rounded-md text-xs font-medium text-muted-foreground/45 cursor-not-allowed"
                  :title="$t('settings.mcp.dialog.stdioDisabledHint')"
                >
                  {{ $t('settings.mcp.dialog.transportCommand') }}
                </button>
                <button
                  type="button"
                  class="px-3 py-1 rounded-md text-xs font-medium transition-colors"
                  :class="transport === 'http'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'"
                  @click="transport = 'http'"
                >
                  HTTP
                </button>
                <button
                  type="button"
                  class="px-3 py-1 rounded-md text-xs font-medium transition-colors"
                  :class="transport === 'sse'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'"
                  @click="transport = 'sse'"
                >
                  SSE
                </button>
              </div>
              <p class="text-[11px] text-muted-foreground/80">
                {{ $t('settings.mcp.dialog.transportHint') }}
              </p>
            </div>
          </div>

          <!-- URL -->
          <div class="grid grid-cols-[84px_1fr] items-center gap-3">
            <Label class="text-xs font-medium text-muted-foreground text-right">
              {{ $t('settings.mcp.dialog.urlLabel') }}
            </Label>
            <Input
              v-model="url"
              :placeholder="transport === 'sse' ? 'https://example.com/sse' : 'https://example.com/mcp'"
              class="h-9 text-xs font-mono"
            />
          </div>

          <!-- Headers -->
          <div class="grid grid-cols-[84px_1fr] items-start gap-3">
            <Label class="text-xs font-medium text-muted-foreground pt-1.5 text-right">
              {{ $t('settings.mcp.dialog.headersLabel') }}
            </Label>
            <div class="space-y-2">
              <div
                v-for="(row, idx) in headerRows"
                :key="idx"
                class="flex items-center gap-2"
              >
                <Input
                  v-model="row.key"
                  :placeholder="$t('settings.mcp.dialog.headerKeyPlaceholder')"
                  class="h-8 text-xs font-mono flex-1"
                />
                <Input
                  v-model="row.value"
                  :placeholder="$t('settings.mcp.dialog.headerValuePlaceholder')"
                  class="h-8 text-xs font-mono flex-[1.4]"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  class="h-8 w-8 text-muted-foreground hover:text-destructive flex-shrink-0"
                  @click="removeHeaderRow(idx)"
                >
                  <Trash2 class="h-3.5 w-3.5" />
                </Button>
              </div>

              <button
                type="button"
                class="inline-flex items-center gap-1 text-xs font-medium text-foreground/80 hover:text-primary transition-colors py-1"
                @click="addHeaderRow"
              >
                <Plus class="h-3.5 w-3.5" />
                <span>{{ $t('common.add') }}</span>
              </button>
              <p class="text-[11px] text-muted-foreground/80">
                {{ $t('settings.mcp.dialog.headersHint') }}
              </p>
            </div>
          </div>
        </template>

        <!-- JSON Mode -->
        <template v-else>
          <div class="grid grid-cols-[84px_1fr] items-start gap-3">
            <Label class="text-xs font-medium text-muted-foreground pt-2 text-right">
              JSON
            </Label>
            <div class="space-y-1.5">
              <Textarea
                v-model="jsonText"
                rows="9"
                spellcheck="false"
                class="font-mono text-xs leading-relaxed resize-y min-h-[168px]"
              />
              <p class="text-[11px] text-muted-foreground/80">
                {{ $t('settings.mcp.dialog.jsonHint') }}
              </p>
            </div>
          </div>

          <div class="grid grid-cols-[84px_1fr] items-start gap-3">
            <Label class="text-xs font-medium text-muted-foreground pt-2 text-right">
              {{ $t('settings.mcp.dialog.noteLabel') }}
            </Label>
            <div class="space-y-1">
              <Input
                v-model="description"
                :placeholder="$t('settings.mcp.dialog.notePlaceholder')"
                class="h-9 text-xs"
              />
              <p class="text-[11px] text-muted-foreground/80">
                {{ $t('settings.mcp.dialog.noteHint') }}
              </p>
            </div>
          </div>
        </template>

        <!-- Collapsible Advanced Section -->
        <div class="grid grid-cols-[84px_1fr] items-start gap-3">
          <div />
          <div>
            <button
              type="button"
              class="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
              @click="showAdvanced = !showAdvanced"
            >
              <component :is="showAdvanced ? ChevronDown : ChevronRight" class="h-3.5 w-3.5" />
              <span>{{ $t('settings.mcp.dialog.advanced') }}</span>
            </button>
          </div>
        </div>

        <div v-if="showAdvanced" class="grid grid-cols-[84px_1fr] items-start gap-3">
          <Label class="text-xs font-medium text-muted-foreground pt-2 text-right">
            {{ $t('settings.mcp.dialog.toolTimeoutLabel') }}
          </Label>
          <div class="space-y-1">
            <Input
              v-model="toolTimeoutInput"
              type="number"
              min="1"
              step="1"
              :placeholder="String(DEFAULT_MCP_TOOL_TIMEOUT_SEC)"
              class="h-9 text-xs font-mono"
            />
            <p class="text-[11px] text-muted-foreground/80">
              {{ $t('settings.mcp.dialog.toolTimeoutHint', { defaultSec: DEFAULT_MCP_TOOL_TIMEOUT_SEC }) }}
            </p>
          </div>
        </div>

        <!-- Inline Error Banner -->
        <div
          v-if="errorMessage"
          class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {{ errorMessage }}
        </div>
      </div>

      <!-- Footer -->
      <DialogFooter class="px-5 py-3.5 bg-muted/10 border-t border-border/50 gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          class="h-8 px-3 text-xs text-muted-foreground"
          @click="emit('update:open', false)"
        >
          {{ $t('common.cancel') }}
        </Button>
        <Button
          type="button"
          size="sm"
          class="h-8 px-4 text-xs font-semibold"
          @click="handleSubmit"
        >
          {{ isEditMode ? $t('settings.mcp.dialog.save') : $t('common.add') }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
