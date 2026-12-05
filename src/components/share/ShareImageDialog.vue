<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import html2canvas from 'html2canvas-pro'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Check, Copy, Download, ExternalLink, RefreshCcw } from 'lucide-vue-next'
import type { Message } from '@/types/chat'
import { t } from '@/locales'
import ConversationShareCard from './ConversationShareCard.vue'

const props = defineProps<{
  open: boolean
  messages: Message[]
  pageTitle?: string
  pageUrl?: string
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
}>()

const captureRef = ref<HTMLElement | null>(null)
const isGenerating = ref(false)
const error = ref<string | null>(null)
const imageBlob = ref<Blob | null>(null)
const imageUrl = ref<string>('')
const generatedAt = ref<number>(Date.now())
const copied = ref(false)
let copiedTimer: number | null = null

const canUseClipboardImage = computed(() => {
  return typeof window !== 'undefined'
    && 'ClipboardItem' in window
    && !!navigator.clipboard
    && typeof navigator.clipboard.write === 'function'
})

function clearCopiedState() {
  if (copiedTimer !== null) {
    window.clearTimeout(copiedTimer)
    copiedTimer = null
  }
  copied.value = false
}

function cleanup() {
  clearCopiedState()
  error.value = null
  imageBlob.value = null
  if (imageUrl.value) {
    URL.revokeObjectURL(imageUrl.value)
  }
  imageUrl.value = ''
}

function setOpen(value: boolean) {
  emit('update:open', value)
  if (!value) cleanup()
}

async function waitForImages(root: HTMLElement) {
  const images = Array.from(root.querySelectorAll<HTMLImageElement>('img'))
  if (images.length === 0) return

  await Promise.allSettled(
    images.map((img) => {
      if (img.complete) return Promise.resolve()
      return new Promise<void>((resolve) => {
        const onDone = () => {
          img.removeEventListener('load', onDone)
          img.removeEventListener('error', onDone)
          resolve()
        }
        img.addEventListener('load', onDone, { once: true })
        img.addEventListener('error', onDone, { once: true })
      })
    })
  )
}

function canvasToPngBlob(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (!b) {
        reject(new Error(t('share.failedEncode')))
        return
      }
      resolve(b)
    }, 'image/png')
  })
}

async function generateImage() {
  if (!captureRef.value) return

  isGenerating.value = true
  error.value = null
  generatedAt.value = Date.now()

  try {
    await nextTick()
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })
    await waitForImages(captureRef.value)

    const canvas = await html2canvas(captureRef.value, {
      backgroundColor: '#FAF8F6',
      useCORS: true,
      scale: 2,
      onclone: (doc) => {
        doc.documentElement.classList.remove('dark')
      },
    })

    const blob = await canvasToPngBlob(canvas)
    imageBlob.value = blob

    if (imageUrl.value) URL.revokeObjectURL(imageUrl.value)
    imageUrl.value = URL.createObjectURL(blob)
  } catch (e) {
    const message = e instanceof Error ? e.message : t('share.failedGenerate')
    error.value = message
  } finally {
    isGenerating.value = false
  }
}

function downloadPng() {
  if (!imageUrl.value) return
  const filename = `orangesidebar-chat-${new Date(generatedAt.value).toISOString().slice(0, 19).replaceAll(':', '-')}.png`
  const a = document.createElement('a')
  a.href = imageUrl.value
  a.download = filename
  a.click()
}

async function copyPng() {
  if (!imageBlob.value) return
  if (!canUseClipboardImage.value) {
    error.value = t('share.copyUnsupported')
    return
  }

  error.value = null
  try {
    const ClipboardItemCtor = (window as any).ClipboardItem
    await navigator.clipboard.write([new ClipboardItemCtor({ 'image/png': imageBlob.value })])
    clearCopiedState()
    copied.value = true
    copiedTimer = window.setTimeout(() => {
      copied.value = false
      copiedTimer = null
    }, 2000)
  } catch (e) {
    const message = e instanceof Error ? e.message : t('share.copyFailed')
    error.value = message
  }
}

function openInNewTab() {
  if (!imageUrl.value) return
  window.open(imageUrl.value, '_blank')
}

watch(
  () => props.open,
  async (open) => {
    if (!open) return
    cleanup()
    await nextTick()
    await generateImage()
  }
)

onBeforeUnmount(() => {
  cleanup()
})
</script>

<template>
  <Dialog :open="open" @update:open="setOpen">
    <DialogContent class="sm:max-w-[520px] max-h-[calc(100vh-2rem)] flex flex-col gap-0 p-0 overflow-hidden">
      <div class="px-6 pt-6 pb-4 pr-12 shrink-0">
        <DialogHeader>
          <DialogTitle>{{ $t('share.title') }}</DialogTitle>
          <DialogDescription>
            {{ $t('share.description') }}
          </DialogDescription>
        </DialogHeader>
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto px-6 pb-4">
        <div v-if="isGenerating" class="rounded-xl border bg-muted/30 p-4 text-sm text-muted-foreground">
          {{ $t('share.generating') }}
        </div>

        <div v-else-if="imageUrl" class="rounded-xl border bg-muted/10 p-2">
          <img :src="imageUrl" :alt="$t('share.previewAlt')" class="w-full h-auto rounded-lg block">
        </div>
      </div>

      <div v-if="error" class="px-6 pb-3 shrink-0 text-sm text-destructive">
        {{ error }}
      </div>

      <DialogFooter class="shrink-0 flex-row flex-wrap items-center justify-between gap-2 p-4 border-t">
        <Button variant="ghost" class="gap-2" :disabled="isGenerating" @click="generateImage">
          <RefreshCcw class="h-4 w-4" />
          {{ $t('common.regenerate') }}
        </Button>
        <div class="flex flex-wrap items-center justify-end gap-2 ml-auto">
          <Button variant="ghost" class="gap-2" :disabled="!imageUrl || isGenerating" @click="openInNewTab">
            <ExternalLink class="h-4 w-4" />
            {{ $t('common.open') }}
          </Button>
          <Button variant="ghost" class="gap-2" :disabled="!imageUrl || isGenerating" @click="downloadPng">
            <Download class="h-4 w-4" />
            {{ $t('common.download') }}
          </Button>
          <Button class="gap-2" :disabled="!imageUrl || isGenerating || !canUseClipboardImage" @click="copyPng">
            <Check v-if="copied" class="h-4 w-4" />
            <Copy v-else class="h-4 w-4" />
            {{ copied ? $t('common.copied') : $t('common.copy') }}
          </Button>
        </div>
      </DialogFooter>

      <!-- Offscreen capture node -->
      <div class="fixed left-[-10000px] top-0 pointer-events-none" aria-hidden="true">
        <div
          ref="captureRef"
          class="w-[720px]"
          style="
            color-scheme: light;
            --background: #FAF8F6;
            --foreground: #1f2937;
            --card: #ffffff;
            --card-foreground: #1f2937;
            --popover: #ffffff;
            --popover-foreground: #1f2937;
            --primary: #f97316;
            --primary-foreground: #ffffff;
            --secondary: rgba(31, 41, 55, 0.06);
            --secondary-foreground: #1f2937;
            --muted: rgba(31, 41, 55, 0.06);
            --muted-foreground: rgba(31, 41, 55, 0.7);
            --accent: rgba(249, 115, 22, 0.12);
            --accent-foreground: #1f2937;
            --destructive: #dc2626;
            --destructive-foreground: #ffffff;
            --border: rgba(17, 24, 39, 0.12);
            --input: rgba(17, 24, 39, 0.12);
            --ring: rgba(31, 41, 55, 0.35);
          "
        >
          <ConversationShareCard
            :messages="messages"
            :page-title="pageTitle"
            :page-url="pageUrl"
            :generated-at="generatedAt"
          />
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>
