import type { ChatAttachment } from '@/types/chat'

export const MAX_IMAGES = 4
export const MAX_ATTACHMENTS = 5
export const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024
export const MAX_IMAGE_DATA_URL_BYTES = 2 * 1024 * 1024
export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024
export const MAX_PDF_FILE_BYTES = 10 * 1024 * 1024
export const MAX_ATTACHMENT_CHARS = 50_000

const MAX_IMAGE_DIMENSION = 2048

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'mdx', 'csv', 'tsv', 'json', 'jsonl',
  'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'log',
  'env', 'rst', 'tex', 'org', 'srt', 'vtt',
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts',
  'vue', 'svelte', 'html', 'htm', 'css', 'scss', 'less',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'c', 'h',
  'cpp', 'hpp', 'cc', 'cs', 'php', 'swift', 'dart',
  'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql', 'graphql', 'gql',
])

const TEXT_FILENAMES = new Set([
  'readme', 'license', 'licence', 'changelog', 'contributing',
  'dockerfile', 'makefile', 'procfile', 'gemfile', 'rakefile',
  '.gitignore', '.gitattributes', '.gitmodules', '.editorconfig',
  '.npmrc', '.nvmrc', '.prettierrc', '.eslintrc', '.env',
])

const IMAGE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif', 'tif', 'tiff',
])

const DIRECT_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
])

const TEXT_MIME_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/xhtml+xml',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-sh',
  'application/x-python-code',
  'application/sql',
  'application/graphql',
  'application/rtf',
])

export const SUPPORTED_ATTACHMENT_ACCEPT = [
  'image/*',
  '.pdf',
  ...Array.from(TEXT_EXTENSIONS).map((ext) => `.${ext}`),
].join(',')

export type AttachmentErrorCode = 'unsupported' | 'too_large' | 'read_failed' | 'pdf_empty'

export class AttachmentError extends Error {
  readonly code: AttachmentErrorCode
  readonly fileName: string
  readonly limitLabel?: string

  constructor(code: AttachmentErrorCode, fileName: string, limitLabel?: string) {
    super(`${code}: ${fileName}`)
    this.name = 'AttachmentError'
    this.code = code
    this.fileName = fileName
    this.limitLabel = limitLabel
  }
}

export type ClassifiedFileKind = 'image' | 'pdf' | 'text' | 'unsupported'

function getFileExtension(fileName: string): string {
  const lower = fileName.trim().toLowerCase()
  const lastDot = lower.lastIndexOf('.')
  if (lastDot <= 0 || lastDot === lower.length - 1) return ''
  return lower.slice(lastDot + 1)
}

function generateAttachmentId(): string {
  return `att_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`
  const mb = kb / 1024
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`
}

export function extractClipboardFiles(clipboardData: DataTransfer | null): File[] {
  if (!clipboardData) return []

  const itemFiles: File[] = []
  if (clipboardData.items) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile()
        if (file) {
          itemFiles.push(file)
        }
      }
    }
  }

  if (itemFiles.length > 0) {
    return itemFiles
  }

  return Array.from(clipboardData.files || [])
}

export function classifyFile(file: File): ClassifiedFileKind {
  const mime = (file.type || '').toLowerCase().split(';')[0].trim()
  const name = (file.name || '').trim().toLowerCase()
  const ext = getFileExtension(name)

  if (mime.startsWith('image/') || (ext && IMAGE_EXTENSIONS.has(ext))) {
    return 'image'
  }

  if (mime === 'application/pdf' || ext === 'pdf') {
    return 'pdf'
  }

  if (
    mime.startsWith('text/') ||
    TEXT_MIME_TYPES.has(mime) ||
    (ext && TEXT_EXTENSIONS.has(ext)) ||
    TEXT_FILENAMES.has(name) ||
    name.startsWith('.env.')
  ) {
    return 'text'
  }

  return 'unsupported'
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result)
      } else {
        reject(new AttachmentError('read_failed', file.name || 'image'))
      }
    }
    reader.onerror = () => {
      reject(new AttachmentError('read_failed', file.name || 'image'))
    }
    reader.readAsDataURL(file)
  })
}

function loadImageElement(src: string, fileName: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new AttachmentError('read_failed', fileName))
    img.src = src
  })
}

async function normalizeImageViaCanvas(dataUrl: string, fileName: string): Promise<string> {
  const img = await loadImageElement(dataUrl, fileName)
  const width = img.naturalWidth || img.width
  const height = img.naturalHeight || img.height
  if (!width || !height) {
    throw new AttachmentError('read_failed', fileName)
  }

  const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(width, height))
  const targetWidth = Math.max(1, Math.round(width * scale))
  const targetHeight = Math.max(1, Math.round(height * scale))

  const canvas = document.createElement('canvas')
  canvas.width = targetWidth
  canvas.height = targetHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new AttachmentError('read_failed', fileName)
  }

  ctx.drawImage(img, 0, 0, targetWidth, targetHeight)

  const pngDataUrl = canvas.toDataURL('image/png')
  if (pngDataUrl.length <= MAX_IMAGE_DATA_URL_BYTES) {
    return pngDataUrl
  }

  const jpegDataUrl = canvas.toDataURL('image/jpeg', 0.85)
  if (jpegDataUrl.length <= MAX_IMAGE_DATA_URL_BYTES) {
    return jpegDataUrl
  }

  return canvas.toDataURL('image/jpeg', 0.7)
}

export async function readImageFileAsDataUrl(file: File): Promise<string> {
  const fileName = file.name || 'image'
  if (file.size <= 0) {
    throw new AttachmentError('read_failed', fileName)
  }
  if (file.size > MAX_IMAGE_FILE_BYTES) {
    throw new AttachmentError('too_large', fileName, formatFileSize(MAX_IMAGE_FILE_BYTES))
  }

  let dataUrl = await readFileAsDataUrl(file)
  dataUrl = dataUrl.replace(/^data:image\/jpg;base64,/i, 'data:image/jpeg;base64,')

  const mimeMatch = /^data:([^;,]+);/i.exec(dataUrl)
  const dataUrlMime = mimeMatch?.[1]?.toLowerCase() || ''

  if (
    DIRECT_IMAGE_MIME_TYPES.has(dataUrlMime) &&
    (dataUrlMime === 'image/gif' || dataUrl.length <= MAX_IMAGE_DATA_URL_BYTES)
  ) {
    return dataUrl
  }

  return normalizeImageViaCanvas(dataUrl, fileName)
}

export async function readTextAttachment(file: File): Promise<ChatAttachment> {
  const fileName = file.name || 'attachment.txt'
  if (file.size > MAX_TEXT_FILE_BYTES) {
    throw new AttachmentError('too_large', fileName, formatFileSize(MAX_TEXT_FILE_BYTES))
  }

  let rawText: string
  try {
    rawText = await file.text()
  } catch {
    throw new AttachmentError('read_failed', fileName)
  }

  if (rawText.includes('\u0000')) {
    throw new AttachmentError('unsupported', fileName)
  }

  const truncated = rawText.length > MAX_ATTACHMENT_CHARS
  const content = truncated ? rawText.slice(0, MAX_ATTACHMENT_CHARS) : rawText

  return {
    id: generateAttachmentId(),
    name: fileName,
    mimeType: file.type || 'text/plain',
    size: file.size,
    content,
    ...(truncated ? { truncated: true } : {}),
  }
}

export async function readPdfAttachment(file: File): Promise<ChatAttachment> {
  const fileName = file.name || 'document.pdf'
  if (file.size > MAX_PDF_FILE_BYTES) {
    throw new AttachmentError('too_large', fileName, formatFileSize(MAX_PDF_FILE_BYTES))
  }

  const { extractFromPDFFile } = await import('@/lib/content/pdf')
  const extracted = await extractFromPDFFile(file)
  const rawText = extracted?.content?.trim() || ''
  if (!rawText) {
    throw new AttachmentError('pdf_empty', fileName)
  }

  const truncated = rawText.length > MAX_ATTACHMENT_CHARS
  const content = truncated ? rawText.slice(0, MAX_ATTACHMENT_CHARS) : rawText

  return {
    id: generateAttachmentId(),
    name: fileName,
    mimeType: 'application/pdf',
    size: file.size,
    content,
    ...(truncated ? { truncated: true } : {}),
  }
}

export function formatAttachmentsForLlm(attachments: ChatAttachment[]): string {
  return attachments
    .map((att) => {
      const safeName = att.name.replace(/"/g, "'")
      const truncatedAttr = att.truncated ? ' truncated="true"' : ''
      return `<attachment name="${safeName}"${truncatedAttr}>\n${att.content}\n</attachment>`
    })
    .join('\n\n')
}
