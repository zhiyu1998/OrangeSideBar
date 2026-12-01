<script setup lang="ts">
import { ref, computed, nextTick } from 'vue'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Send, Square, ImagePlus, X, Globe, Layers, MousePointerClick } from 'lucide-vue-next'
import ModelSelector from './ModelSelector.vue'
import ReasoningEffortSelector from './ReasoningEffortSelector.vue'
import BorderBeam from '@/components/inspira/ui/BorderBeam.vue'
import TabMentionPopover from './TabMentionPopover.vue'

interface Props {
  isStreaming?: boolean
  disabled?: boolean
  agentMode?: boolean
}

const props = defineProps<Props>()

interface SelectedTab {
  type: 'all' | 'single'
  tabId?: number
  tabTitle?: string
}

const emit = defineEmits<{
  send: [content: string, images?: string[], tabs?: SelectedTab[]]
  stop: []
  'update:agentMode': [value: boolean]
}>()

const inputText = ref('')
const images = ref<string[]>([])
const selectedTabs = ref<SelectedTab[]>([])
const showTabPopover = ref(false)
const atPosition = ref(-1) // Track position of @
const cursorAtOpen = ref(-1) // Track cursor position when popover opened
const textareaRef = ref<HTMLTextAreaElement | null>(null)
const tabPopoverRef = ref<InstanceType<typeof TabMentionPopover> | null>(null)

const canSend = computed(() => {
  return (inputText.value.trim() || images.value.length > 0 || selectedTabs.value.length > 0) && !props.disabled
})

function handleSend() {
  if (!canSend.value) return

  emit('send', 
    inputText.value.trim(), 
    images.value.length > 0 ? [...images.value] : undefined,
    selectedTabs.value.length > 0 ? [...selectedTabs.value] : undefined
  )
  inputText.value = ''
  images.value = []
  selectedTabs.value = []

  // Reset textarea height
  if (textareaRef.value) {
    textareaRef.value.style.height = 'auto'
  }
}

function handleStop() {
  emit('stop')
}

function handleKeydown(e: KeyboardEvent) {
  if (showTabPopover.value) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      tabPopoverRef.value?.moveSelection('down')
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      tabPopoverRef.value?.moveSelection('up')
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      tabPopoverRef.value?.selectActive()
      return
    }
    if (e.key === 'Escape') {
      showTabPopover.value = false
      atPosition.value = -1
      cursorAtOpen.value = -1
      return
    }
  }

  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    if (props.isStreaming) {
      handleStop()
    } else {
      handleSend()
    }
  }
}

function handleInput(e: Event) {
  const target = e.target as HTMLTextAreaElement
  
  // Detect @ for tab mention
  const value = target.value
  const cursorPosition = target.selectionStart || 0
  const textBeforeCursor = value.substring(0, cursorPosition)
  
  if (textBeforeCursor.endsWith('@')) {
    showTabPopover.value = true
    atPosition.value = cursorPosition - 1
    cursorAtOpen.value = cursorPosition // Track cursor at the moment @ was typed
  } else if (showTabPopover.value) {
    // Update cursor position as user types search query
    cursorAtOpen.value = cursorPosition
    // If popover is open, check if @ still exists before current cursor
    const lastAt = textBeforeCursor.lastIndexOf('@')
    if (lastAt === -1 || lastAt < atPosition.value) {
      showTabPopover.value = false
      atPosition.value = -1
      cursorAtOpen.value = -1
    }
  }

  // Auto-resize textarea
  target.style.height = 'auto'
  target.style.height = Math.min(target.scrollHeight, 200) + 'px'
}

function handleTabSelect(tab: SelectedTab) {
  if (tab.type === 'all') {
    selectedTabs.value = [tab]
  } else {
    if (selectedTabs.value.some(t => t.type === 'all')) {
      selectedTabs.value = []
    }
    if (selectedTabs.value.length < 10) {
      if (!selectedTabs.value.find(t => t.tabId === tab.tabId)) {
        selectedTabs.value.push(tab)
      }
    }
  }
  
  // Precise removal of @ and any search text after it
  const value = inputText.value
  
  if (atPosition.value !== -1 && cursorAtOpen.value !== -1) {
    const before = value.substring(0, atPosition.value)
    const after = value.substring(cursorAtOpen.value)
    inputText.value = before + after
  }
  
  showTabPopover.value = false
  atPosition.value = -1
  cursorAtOpen.value = -1
  
  nextTick(() => {
    textareaRef.value?.focus()
  })
}

function removeTab(index: number) {
  selectedTabs.value.splice(index, 1)
}

function handleImageUpload() {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.multiple = true
  input.onchange = async (e) => {
    const files = (e.target as HTMLInputElement).files
    if (!files) return

    for (const file of Array.from(files)) {
      const reader = new FileReader()
      reader.onload = (ev) => {
        const result = ev.target?.result as string
        if (result && images.value.length < 4) {
          images.value.push(result)
        }
      }
      reader.readAsDataURL(file)
    }
  }
  input.click()
}

function removeImage(index: number) {
  images.value.splice(index, 1)
}
</script>

<template>
  <div class="border-t bg-background p-3 space-y-3 relative">
    <!-- Tab Mention Popover -->
    <TabMentionPopover 
      v-if="showTabPopover"
      ref="tabPopoverRef"
      @select="handleTabSelect"
      @close="showTabPopover = false"
    />

    <!-- Model Selector & Agent Toggle -->
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2 min-w-0">
        <ModelSelector />
        <ReasoningEffortSelector />
      </div>

      <Button
        type="button"
        variant="outline"
        size="sm"
        class="h-7 gap-1.5 px-2.5 text-xs flex-shrink-0 transition-colors"
        :class="agentMode
          ? 'border-primary/60 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary'
          : 'text-muted-foreground hover:text-foreground'"
        :title="$t('chat.agent.toggleTitle')"
        :disabled="disabled || isStreaming"
        @click="emit('update:agentMode', !agentMode)"
      >
        <MousePointerClick class="h-3.5 w-3.5" />
        <span>{{ $t('chat.agent.toggle') }}</span>
      </Button>
    </div>

    <!-- Selected Tabs Pills -->
    <div v-if="selectedTabs.length > 0" class="flex flex-wrap gap-2">
      <div
        v-for="(tab, idx) in selectedTabs"
        :key="idx"
        class="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-primary/10 border border-primary/20 text-primary animate-in zoom-in-95 duration-200"
      >
        <Layers v-if="tab.type === 'all'" class="w-3 h-3" />
        <Globe v-else class="w-3 h-3" />
        <span class="text-[10px] font-bold max-w-[150px] truncate uppercase tracking-wider">{{ tab.tabTitle }}</span>
        <button 
          class="hover:bg-primary/20 rounded-full p-0.5 transition-colors"
          @click="removeTab(idx)"
        >
          <X class="w-3 h-3" />
        </button>
      </div>
    </div>

    <!-- Image Preview -->
    <div v-if="images.length > 0" class="flex flex-wrap gap-2">
      <div
        v-for="(img, idx) in images"
        :key="idx"
        class="relative group"
      >
        <img
          :src="img"
          class="w-16 h-16 rounded-md border object-cover"
          :alt="$t('chat.uploadPreview')"
        >
        <Button
          variant="destructive"
          size="icon"
          class="absolute -top-1.5 -right-1.5 w-5 h-5 opacity-0 group-hover:opacity-100 transition-opacity"
          @click="removeImage(idx)"
        >
          <X class="w-3 h-3" />
        </Button>
      </div>
    </div>

    <!-- Input Area -->
    <div class="relative group">
      <div class="relative z-10 flex items-end gap-1.5 rounded-2xl border border-border/60 bg-muted/30 px-2 py-1.5 transition-colors duration-200 group-focus-within:border-primary/50 group-focus-within:bg-background">
        <!-- Image Upload -->
        <Button
          variant="ghost"
          size="icon"
          class="h-9 w-9 flex-shrink-0 rounded-xl text-muted-foreground hover:text-foreground"
          :disabled="images.length >= 4 || isStreaming"
          @click="handleImageUpload"
        >
          <ImagePlus class="w-4 h-4" />
        </Button>

        <!-- Text Input -->
        <Textarea
          ref="textareaRef"
          v-model="inputText"
          :placeholder="agentMode ? $t('chat.agent.inputPlaceholder') : $t('chat.inputPlaceholder')"
          class="min-h-[36px] max-h-[200px] flex-1 resize-none border-none bg-transparent px-2 py-2 shadow-none focus-visible:ring-0 dark:bg-transparent"
          rows="1"
          :disabled="disabled"
          @keydown="handleKeydown"
          @input="handleInput"
        />

        <!-- Send/Stop Button -->
        <Button
          v-if="isStreaming"
          variant="destructive"
          size="icon"
          class="h-9 w-9 flex-shrink-0 rounded-full"
          @click="handleStop"
        >
          <Square class="w-4 h-4" />
        </Button>
        <Button
          v-else
          size="icon"
          class="h-9 w-9 flex-shrink-0 rounded-full shadow-sm"
          :disabled="!canSend"
          @click="handleSend"
        >
          <Send class="w-4 h-4" />
        </Button>
      </div>

      <!-- Border Beam Effect -->
      <div class="absolute inset-0 rounded-2xl pointer-events-none overflow-hidden">
        <BorderBeam
          v-if="!disabled"
          :size="150"
          :duration="10"
          :border-width="1.5"
          color-from="var(--primary)"
          color-to="var(--accent)"
        />
      </div>
    </div>
  </div>
</template>
