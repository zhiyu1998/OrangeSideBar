<script setup lang="ts">
import { computed } from 'vue'
import { Loader2, Plug, RefreshCw, Settings } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useSettingsStore } from '@/stores/settings'
import { testMcpServer } from '@/lib/mcp'
import type { McpServerConfig } from '@/types/mcp'

const props = defineProps<{
  disabled?: boolean
}>()

const settingsStore = useSettingsStore()

const servers = computed(() => settingsStore.mcpServers)
const enabledCount = computed(() => settingsStore.enabledMcpServers.length)

function getToolCountText(server: McpServerConfig): number {
  const tools = settingsStore.cachedMcpTools[server.id] || []
  const disabledSet = new Set(server.disabledTools || [])
  return tools.filter((tool) => !disabledSet.has(tool.name)).length
}

async function refreshServer(server: McpServerConfig) {
  if (settingsStore.mcpServerLoading[server.id]) return
  settingsStore.setMcpServerLoading(server.id, true)
  try {
    const res = await testMcpServer(server)
    if (res.ok) {
      settingsStore.setMcpServerTools(server.id, res.tools)
    }
  } finally {
    settingsStore.setMcpServerLoading(server.id, false)
  }
}

function openMcpSettings() {
  if (typeof chrome !== 'undefined' && chrome.tabs?.create && chrome.runtime?.getURL) {
    void chrome.tabs.create({
      url: chrome.runtime.getURL('src/settings/index.html#mcp'),
    })
    return
  }
  chrome.runtime?.openOptionsPage?.()
}
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <Button
        type="button"
        variant="outline"
        size="sm"
        class="h-7 gap-1 px-2 text-xs flex-shrink-0 transition-colors"
        :class="enabledCount > 0
          ? 'border-primary/60 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary'
          : 'text-muted-foreground hover:text-foreground'"
        :title="$t('chat.mcp.selectorTitle')"
        :disabled="props.disabled"
      >
        <Plug class="h-3.5 w-3.5" />
        <span>MCP</span>
        <span
          v-if="enabledCount > 0"
          class="rounded-full bg-primary/20 px-1.5 text-[10px] font-semibold leading-tight"
        >
          {{ enabledCount }}
        </span>
      </Button>
    </DropdownMenuTrigger>

    <DropdownMenuContent align="end" class="w-72 p-1.5">
      <div class="px-2 py-1.5 flex items-center justify-between">
        <span class="text-xs font-semibold text-foreground">{{ $t('chat.mcp.menuTitle') }}</span>
        <span v-if="enabledCount > 0" class="text-[11px] text-muted-foreground">
          {{ $t('chat.mcp.activeSummary', { servers: enabledCount, tools: settingsStore.enabledMcpToolCount }) }}
        </span>
      </div>

      <DropdownMenuSeparator />

      <div v-if="servers.length === 0" class="px-2.5 py-4 text-center space-y-1">
        <p class="text-xs text-muted-foreground">{{ $t('chat.mcp.emptyServers') }}</p>
      </div>

      <div v-else class="max-h-60 overflow-y-auto space-y-1 py-1">
        <div
          v-for="server in servers"
          :key="server.id"
          class="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-accent/60 transition-colors"
        >
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5">
              <span class="text-xs font-medium font-mono truncate text-foreground">
                {{ server.name }}
              </span>
              <span class="rounded border px-1 py-0 text-[9px] uppercase text-muted-foreground">
                {{ server.transport }}
              </span>
            </div>
            <p class="text-[10px] text-muted-foreground truncate">
              {{ $t('chat.mcp.toolCount', { n: getToolCountText(server) }) }}
            </p>
          </div>

          <div class="flex items-center gap-1.5 flex-shrink-0">
            <button
              type="button"
              class="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors"
              :title="$t('common.refresh')"
              :disabled="settingsStore.mcpServerLoading[server.id]"
              @click.stop="refreshServer(server)"
            >
              <Loader2
                v-if="settingsStore.mcpServerLoading[server.id]"
                class="h-3 w-3 animate-spin"
              />
              <RefreshCw v-else class="h-3 w-3" />
            </button>

            <Switch
              :model-value="server.enabled"
              @update:model-value="(val: boolean) => settingsStore.setMcpServerEnabled(server.id, val)"
            />
          </div>
        </div>
      </div>

      <DropdownMenuSeparator />

      <button
        type="button"
        class="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent/70 transition-colors"
        @click="openMcpSettings"
      >
        <Settings class="h-3.5 w-3.5" />
        <span>{{ $t('chat.mcp.manageServers') }}</span>
      </button>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
