<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Send, Square, Paperclip, FileText, X, Globe, Layers, MousePointerClick } from 'lucide-vue-next'
import ModelSelector from './ModelSelector.vue'
import ReasoningEffortSelector from './ReasoningEffortSelector.vue'
import McpSelector from './McpSelector.vue'
import BorderBeam from '@/components/inspira/ui/BorderBeam.vue'
import TabMentionPopover from './TabMentionPopover.vue'
import { t } from '@/locales'
import type { ChatAttachment } from '@/types/chat'
import {
  AttachmentError,
  MAX_ATTACHMENTS,
  MAX_IMAGES,
  SUPPORTED_ATTACHMENT_ACCEPT,
  classifyFile,
  extractClipboardFiles,
  formatFileSize,
  readImageFileAsDataUrl,
  readPdfAttachment,
  readTextAttachment,
} from '@/lib/attachments'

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
  send: [content: string, images?: string[], tabs?: SelectedTab[], attachments?: ChatAttachment[]]
  stop: []
  'update:agentMode': [value: boolean]
  notice: [payload: { type: 'success' | 'error'; text: string }]
}>()

const inputText = ref('')
const images = ref<string[]>([])
const attachments = ref<ChatAttachment[]>([])
const selectedTabs = ref<SelectedTab[]>([])
const showTabPopover = ref(false)
const atPosition = ref(-1) // Track position of @
const cursorAtOpen = ref(-1) // Track cursor position when popover opened
const textareaRef = ref<InstanceType<typeof Textarea> | HTMLTextAreaElement | null>(null)
const tabPopoverRef = ref<InstanceType<typeof TabMentionPopover> | null>(null)
const isDraggingFiles = ref(false)
let dragDepth = 0

function getTextareaEl(): HTMLTextAreaElement | null {
  const target = textareaRef.value
  if (!target) return null
  if (target instanceof HTMLTextAreaElement) return target
  const el = (target as { $el?: unknown }).$el
  return el instanceof HTMLTextAreaElement ? el : null
}

const canSend = computed(() => {
  return (
    (inputText.value.trim() ||
      images.value.length > 0 ||
      attachments.value.length > 0 ||
      selectedTabs.value.length > 0) &&
    !props.disabled
  )
})

function handleSend() {
  if (!canSend.value) return

  emit(
    'send',
    inputText.value.trim(),
    images.value.length > 0 ? [...images.value] : undefined,
    selectedTabs.value.length > 0 ? [...selectedTabs.value] : undefined,
    attachments.value.length > 0 ? [...attachments.value] : undefined
  )
  inputText.value = ''
  images.value = []
  attachments.value = []
  selectedTabs.value = []

  // Reset textarea height
  const textarea = getTextareaEl()
  if (textarea) {
    textarea.style.height = 'auto'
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
    getTextareaEl()?.focus()
  })
}

function removeTab(index: number) {
  selectedTabs.value.splice(index, 1)
}

function emitErrorNotice(text: string) {
  emit('notice', { type: 'error', text })
}

function formatAttachmentErrorMessage(err: unknown, fallbackFileName: string): string {
  if (err instanceof AttachmentError) {
    const name = err.fileName || fallbackFileName
    switch (err.code) {
      case 'too_large':
        return t('chat.attachments.fileTooLarge', {
          name,
          limit: err.limitLabel || '',
        })
      case 'unsupported':
        return t('chat.attachments.unsupportedFile', { name })
      case 'pdf_empty':
        return t('chat.attachments.pdfEmpty', { name })
      case 'read_failed':
      default:
        return t('chat.attachments.readFailed', { name })
    }
  }
  return t('chat.attachments.readFailed', { name: fallbackFileName })
}

async function processFiles(files: File[]) {
  if (files.length === 0 || props.disabled) return

  for (const file of files) {
    const kind = classifyFile(file)
    const displayName = file.name || t('common.untitled')

    if (kind === 'image') {
      if (images.value.length >= MAX_IMAGES) {
        emitErrorNotice(t('chat.attachments.maxImages', { n: MAX_IMAGES }))
        continue
      }
      try {
        const dataUrl = await readImageFileAsDataUrl(file)
        if (images.value.length >= MAX_IMAGES) {
          emitErrorNotice(t('chat.attachments.maxImages', { n: MAX_IMAGES }))
          continue
        }
        images.value.push(dataUrl)
      } catch (err) {
        emitErrorNotice(formatAttachmentErrorMessage(err, displayName))
      }
      continue
    }

    if (kind === 'text' || kind === 'pdf') {
      if (attachments.value.length >= MAX_ATTACHMENTS) {
        emitErrorNotice(t('chat.attachments.maxFiles', { n: MAX_ATTACHMENTS }))
        continue
      }
      try {
        const attachment =
          kind === 'pdf'
            ? await readPdfAttachment(file)
            : await readTextAttachment(file)
        if (attachments.value.length >= MAX_ATTACHMENTS) {
          emitErrorNotice(t('chat.attachments.maxFiles', { n: MAX_ATTACHMENTS }))
          continue
        }
        attachments.value.push(attachment)
      } catch (err) {
        emitErrorNotice(formatAttachmentErrorMessage(err, displayName))
      }
      continue
    }

    emitErrorNotice(t('chat.attachments.unsupportedFile', { name: displayName }))
  }
}

function handleFileUpload() {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = SUPPORTED_ATTACHMENT_ACCEPT
  input.multiple = true
  input.onchange = async (e) => {
    const files = (e.target as HTMLInputElement).files
    if (!files || files.length === 0) return
    await processFiles(Array.from(files))
  }
  input.click()
}

function handlePaste(e: ClipboardEvent) {
  if (props.disabled) return
  const files = extractClipboardFiles(e.clipboardData)
  if (files.length === 0) return

  e.preventDefault()
  void processFiles(files)
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tagName = target.tagName
  return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT'
}

function handleWindowPaste(e: ClipboardEvent) {
  if (props.disabled || e.defaultPrevented) return
  if (isEditableTarget(e.target)) return
  if (document.querySelector('[role="dialog"]')) return

  const files = extractClipboardFiles(e.clipboardData)
  if (files.length === 0) return

  e.preventDefault()
  void processFiles(files)
  nextTick(() => {
    getTextareaEl()?.focus()
  })
}

function hasDraggedFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types || []).includes('Files')
}

function handleDragEnter(e: DragEvent) {
  if (props.disabled || !hasDraggedFiles(e)) return
  e.preventDefault()
  dragDepth += 1
  isDraggingFiles.value = true
}

function handleDragOver(e: DragEvent) {
  if (props.disabled || !hasDraggedFiles(e)) return
  e.preventDefault()
  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = 'copy'
  }
  isDraggingFiles.value = true
}

function handleDragLeave(e: DragEvent) {
  if (!isDraggingFiles.value && dragDepth === 0) return
  e.preventDefault()
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) {
    isDraggingFiles.value = false
  }
}

function handleDrop(e: DragEvent) {
  if (!hasDraggedFiles(e)) return
  e.preventDefault()
  dragDepth = 0
  isDraggingFiles.value = false
  if (props.disabled) return

  const files = Array.from(e.dataTransfer?.files || [])
  if (files.length > 0) {
    void processFiles(files)
    nextTick(() => {
      getTextareaEl()?.focus()
    })
  }
}

function removeImage(index: number) {
  images.value.splice(index, 1)
}

function removeAttachment(index: number) {
  attachments.value.splice(index, 1)
}

onMounted(() => {
  window.addEventListener('paste', handleWindowPaste)
})

onBeforeUnmount(() => {
  window.removeEventListener('paste', handleWindowPaste)
})
</script>

<template>
  <div
    class="border-t bg-background p-3 space-y-3 relative transition-colors"
    :class="{ 'bg-primary/5': isDraggingFiles }"
    @dragenter="handleDragEnter"
    @dragover="handleDragOver"
    @dragleave="handleDragLeave"
    @drop="handleDrop"
  >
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

      <div class="flex items-center gap-1.5 flex-shrink-0">
        <McpSelector :disabled="disabled || isStreaming" />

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

    <!-- Image & File Attachment Preview -->
    <div v-if="images.length > 0 || attachments.length > 0" class="space-y-2">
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

      <div v-if="attachments.length > 0" class="flex flex-wrap gap-1.5">
        <div
          v-for="(att, idx) in attachments"
          :key="att.id"
          class="group/att flex items-center gap-1.5 max-w-full rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1 text-xs"
        >
          <FileText class="w-3.5 h-3.5 flex-shrink-0 text-primary" />
          <span class="max-w-[160px] truncate font-medium text-foreground" :title="att.name">{{ att.name }}</span>
          <span class="flex-shrink-0 text-[11px] text-muted-foreground">{{ formatFileSize(att.size) }}</span>
          <span
            v-if="att.truncated"
            class="flex-shrink-0 rounded bg-amber-500/15 px-1 py-0.2 text-[10px] text-amber-600 dark:text-amber-400"
          >
            {{ $t('chat.attachments.truncated') }}
          </span>
          <button
            type="button"
            class="ml-0.5 rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
            :aria-label="$t('chat.attachments.remove')"
            :title="$t('chat.attachments.remove')"
            @click="removeAttachment(idx)"
          >
            <X class="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>

    <!-- Drop Overlay -->
    <div
      v-if="isDraggingFiles"
      class="pointer-events-none flex items-center justify-center rounded-xl border border-dashed border-primary/60 bg-primary/10 px-3 py-2 text-xs font-medium text-primary"
    >
      {{ $t('chat.attachments.dropHint') }}
    </div>

    <!-- Input Area -->
    <div class="relative group">
      <div class="relative z-10 flex items-end gap-1.5 rounded-2xl border border-border/60 bg-muted/30 px-2 py-1.5 transition-colors duration-200 group-focus-within:border-primary/50 group-focus-within:bg-background">
        <!-- File & Image Upload -->
        <Button
          type="button"
          variant="ghost"
          size="icon"
          class="h-9 w-9 flex-shrink-0 rounded-xl text-muted-foreground hover:text-foreground"
          :title="$t('chat.attachments.buttonTitle')"
          :disabled="(images.length >= MAX_IMAGES && attachments.length >= MAX_ATTACHMENTS) || isStreaming || disabled"
          @click="handleFileUpload"
        >
          <Paperclip class="w-4 h-4" />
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
          @paste="handlePaste"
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
