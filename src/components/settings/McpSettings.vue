<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Trash2,
  Wrench,
  XCircle,
} from 'lucide-vue-next'
import { useSettingsStore } from '@/stores/settings'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { testMcpServer } from '@/lib/mcp'
import type { McpServerConfig, McpServerDraft, McpTestResult } from '@/types/mcp'
import McpServerDialog from './McpServerDialog.vue'

const settingsStore = useSettingsStore()

const isDialogOpen = ref(false)
const editingServer = ref<McpServerConfig | null>(null)
const testResults = ref<Record<string, McpTestResult>>({})
const expandedTools = ref<Record<string, boolean>>({})
const isRefreshingAll = ref(false)

const servers = computed(() => settingsStore.mcpServers)
const existingNames = computed(() => servers.value.map((s) => s.name))

function openAddDialog() {
  editingServer.value = null
  isDialogOpen.value = true
}

function openEditDialog(server: McpServerConfig) {
  editingServer.value = server
  isDialogOpen.value = true
}

function isToolEnabled(server: McpServerConfig, toolName: string): boolean {
  return !(server.disabledTools || []).includes(toolName)
}

function getEnabledToolCount(server: McpServerConfig): number {
  const tools = settingsStore.cachedMcpTools[server.id] || []
  const disabledSet = new Set(server.disabledTools || [])
  return tools.filter((tool) => !disabledSet.has(tool.name)).length
}

async function runServerTest(server: McpServerConfig) {
  settingsStore.setMcpServerLoading(server.id, true)
  try {
    const result = await testMcpServer(server)
    testResults.value = {
      ...testResults.value,
      [server.id]: result,
    }
    if (result.ok) {
      settingsStore.setMcpServerTools(server.id, result.tools)
      expandedTools.value = {
        ...expandedTools.value,
        [server.id]: true,
      }
    }
  } finally {
    settingsStore.setMcpServerLoading(server.id, false)
  }
}

async function refreshAllServers() {
  if (servers.value.length === 0 || isRefreshingAll.value) return
  isRefreshingAll.value = true
  try {
    await Promise.allSettled(servers.value.map((server) => runServerTest(server)))
  } finally {
    isRefreshingAll.value = false
  }
}

function handleSaveDialog(payload: {
  mode: 'add' | 'edit'
  id?: string
  servers: McpServerDraft[]
}) {
  if (payload.mode === 'edit' && payload.id && payload.servers[0]) {
    const draft = payload.servers[0]
    const existing = servers.value.find((s) => s.id === payload.id)
    const connectionChanged =
      existing &&
      (existing.url !== draft.url ||
        existing.transport !== draft.transport ||
        JSON.stringify(existing.headers || {}) !== JSON.stringify(draft.headers || {}))

    settingsStore.updateMcpServer(payload.id, {
      name: draft.name,
      description: draft.description,
      transport: draft.transport,
      url: draft.url,
      headers: draft.headers,
      toolTimeoutSec: draft.toolTimeoutSec,
    })

    const updated = settingsStore.mcpServers.find((s) => s.id === payload.id)
    if (updated && connectionChanged) {
      void runServerTest(updated)
    }
    return
  }

  const now = Date.now()
  const added: McpServerConfig[] = payload.servers.map((draft, idx) => ({
    id: `mcp_${now}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
    name: draft.name,
    description: draft.description,
    transport: draft.transport,
    url: draft.url,
    headers: draft.headers,
    toolTimeoutSec: draft.toolTimeoutSec,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  }))

  for (const server of added) {
    settingsStore.addMcpServer(server)
    void runServerTest(server)
  }
}

function handleRemoveServer(id: string) {
  settingsStore.removeMcpServer(id)
  const nextResults = { ...testResults.value }
  delete nextResults[id]
  testResults.value = nextResults
}

function toggleToolsSection(id: string) {
  expandedTools.value = {
    ...expandedTools.value,
    [id]: !expandedTools.value[id],
  }
}
</script>

<template>
  <div class="space-y-6 pb-8">
    <!-- Top Intro Card -->
    <div class="rounded-2xl border bg-card/70 backdrop-blur-sm p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
      <div class="space-y-1 min-w-0">
        <div class="flex items-center gap-2">
          <Plug class="h-4.5 w-4.5 text-primary flex-shrink-0" />
          <h3 class="text-base font-bold tracking-tight text-foreground">
            {{ $t('settings.mcp.title') }}
          </h3>
        </div>
        <p class="text-xs text-muted-foreground leading-relaxed">
          {{ $t('settings.mcp.description') }}
        </p>
      </div>

      <div class="flex items-center gap-2 flex-shrink-0">
        <Button
          v-if="servers.length > 0"
          type="button"
          variant="outline"
          size="sm"
          class="h-8 gap-1.5 text-xs"
          :disabled="isRefreshingAll"
          @click="refreshAllServers"
        >
          <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': isRefreshingAll }" />
          <span>{{ $t('settings.mcp.refreshAll') }}</span>
        </Button>

        <Button
          type="button"
          size="sm"
          class="h-8 gap-1.5 text-xs font-semibold"
          @click="openAddDialog"
        >
          <Plus class="h-3.5 w-3.5" />
          <span>{{ $t('settings.mcp.addServer') }}</span>
        </Button>
      </div>
    </div>

    <!-- Empty State -->
    <div
      v-if="servers.length === 0"
      class="rounded-2xl border border-dashed bg-muted/20 p-10 text-center space-y-3"
    >
      <div class="w-11 h-11 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center mx-auto">
        <Plug class="h-5 w-5 text-primary" />
      </div>
      <div class="space-y-1 max-w-md mx-auto">
        <h4 class="text-sm font-semibold text-foreground">
          {{ $t('settings.mcp.emptyTitle') }}
        </h4>
        <p class="text-xs text-muted-foreground leading-relaxed">
          {{ $t('settings.mcp.emptyDesc') }}
        </p>
      </div>
      <Button
        type="button"
        size="sm"
        class="h-8 gap-1.5 text-xs font-semibold"
        @click="openAddDialog"
      >
        <Plus class="h-3.5 w-3.5" />
        <span>{{ $t('settings.mcp.addServer') }}</span>
      </Button>
    </div>

    <!-- Server Cards -->
    <div v-else class="space-y-3">
      <div
        v-for="server in servers"
        :key="server.id"
        class="rounded-2xl border bg-card/80 backdrop-blur-sm p-4 space-y-3 transition-colors"
        :class="{ 'opacity-75': !server.enabled }"
      >
        <div class="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          <div class="min-w-0 space-y-1.5">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-sm font-semibold text-foreground font-mono">
                {{ server.name }}
              </span>
              <Badge variant="outline" class="text-[10px] uppercase tracking-wider px-1.5 py-0">
                {{ server.transport }}
              </Badge>
              <Badge
                v-if="testResults[server.id]?.ok"
                variant="secondary"
                class="text-[10px] gap-1 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20"
              >
                <CheckCircle2 class="h-3 w-3" />
                <span>
                  {{ $t('settings.mcp.connectedTools', { n: (settingsStore.cachedMcpTools[server.id] || []).length }) }}
                </span>
              </Badge>
              <Badge
                v-else-if="testResults[server.id] && !testResults[server.id].ok"
                variant="secondary"
                class="text-[10px] gap-1 bg-destructive/10 text-destructive border-destructive/20"
              >
                <XCircle class="h-3 w-3" />
                <span>{{ $t('settings.mcp.connectionFailed') }}</span>
              </Badge>
              <Badge
                v-else-if="(settingsStore.cachedMcpTools[server.id] || []).length > 0"
                variant="secondary"
                class="text-[10px] gap-1"
              >
                <Wrench class="h-3 w-3" />
                <span>
                  {{ $t('settings.mcp.cachedToolsCount', { n: getEnabledToolCount(server), total: (settingsStore.cachedMcpTools[server.id] || []).length }) }}
                </span>
              </Badge>
            </div>

            <p class="text-xs font-mono text-muted-foreground break-all">
              {{ server.url }}
            </p>

            <p v-if="server.description" class="text-xs text-muted-foreground/90">
              {{ server.description }}
            </p>

            <p
              v-if="testResults[server.id] && !testResults[server.id].ok && testResults[server.id].error"
              class="text-[11px] text-destructive break-all"
            >
              {{ testResults[server.id].error }}
            </p>
          </div>

          <!-- Controls -->
          <div class="flex items-center gap-2 flex-shrink-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              class="h-7 px-2.5 gap-1.5 text-xs"
              :disabled="settingsStore.mcpServerLoading[server.id]"
              @click="runServerTest(server)"
            >
              <Loader2
                v-if="settingsStore.mcpServerLoading[server.id]"
                class="h-3 w-3 animate-spin"
              />
              <RefreshCw v-else class="h-3 w-3" />
              <span>{{ $t('settings.mcp.testAndSync') }}</span>
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="h-7 w-7 text-muted-foreground hover:text-foreground"
              :title="$t('settings.mcp.editServer')"
              @click="openEditDialog(server)"
            >
              <Pencil class="h-3.5 w-3.5" />
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="h-7 w-7 text-muted-foreground hover:text-destructive"
              :title="$t('settings.mcp.deleteServer')"
              @click="handleRemoveServer(server.id)"
            >
              <Trash2 class="h-3.5 w-3.5" />
            </Button>

            <Switch
              :model-value="server.enabled"
              @update:model-value="(val: boolean) => settingsStore.setMcpServerEnabled(server.id, val)"
            />
          </div>
        </div>

        <!-- Discovered Tools Accordion -->
        <div
          v-if="(settingsStore.cachedMcpTools[server.id] || []).length > 0"
          class="border-t border-border/50 pt-2.5"
        >
          <button
            type="button"
            class="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
            @click="toggleToolsSection(server.id)"
          >
            <component
              :is="expandedTools[server.id] ? ChevronDown : ChevronRight"
              class="h-3.5 w-3.5"
            />
            <Wrench class="h-3 w-3" />
            <span>
              {{ $t('settings.mcp.toolsListLabel', {
                enabled: getEnabledToolCount(server),
                total: (settingsStore.cachedMcpTools[server.id] || []).length,
              }) }}
            </span>
          </button>

          <div
            v-if="expandedTools[server.id]"
            class="mt-2.5 grid grid-cols-1 md:grid-cols-2 gap-2"
          >
            <div
              v-for="tool in settingsStore.cachedMcpTools[server.id]"
              :key="tool.name"
              class="flex items-start justify-between gap-2.5 rounded-xl border border-border/60 bg-background/60 px-3 py-2"
            >
              <div class="min-w-0 space-y-0.5">
                <p class="text-xs font-mono font-semibold text-foreground truncate">
                  {{ tool.name }}
                </p>
                <p
                  v-if="tool.description"
                  class="text-[11px] text-muted-foreground line-clamp-2 leading-snug"
                >
                  {{ tool.description }}
                </p>
              </div>

              <Switch
                class="mt-0.5 flex-shrink-0"
                :model-value="isToolEnabled(server, tool.name)"
                @update:model-value="(val: boolean) => settingsStore.toggleMcpToolEnabled(server.id, tool.name, val)"
              />
            </div>
          </div>
        </div>
      </div>
    </div>

    <McpServerDialog
      :open="isDialogOpen"
      :server="editingServer"
      :existing-names="existingNames"
      @update:open="isDialogOpen = $event"
      @save="handleSaveDialog"
    />
  </div>
</template>
