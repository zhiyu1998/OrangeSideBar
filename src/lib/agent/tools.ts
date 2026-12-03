import type { ToolDefinition } from '@/lib/llm/types'
import {
  formatNetworkDetailForLLM,
  formatNetworkListForLLM,
  getDevToolsNetworkRequestDetail,
  listDevToolsNetworkRequests,
} from './network'
import type {
  BrowserDriver,
  NavigateAction,
  PageStateSnapshot,
  ScrollDirection,
} from './types'

export const AGENT_TOOLS: ToolDefinition[] = [
  {
    name: 'get_page_state',
    description:
      'Inspect the current webpage: returns URL, title, scroll position, a numbered list of interactive elements ([1], [2], ...), and a visible text excerpt. Always call this before clicking or typing, and after actions that change the page.',
    parameters: {
      type: 'object',
      properties: {
        max_elements: {
          type: 'integer',
          description: 'Maximum number of interactive elements to list (default 100, max 200).',
        },
        max_text_chars: {
          type: 'integer',
          description: 'Maximum characters of page text excerpt to return (default 2500).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'click',
    description:
      'Click an interactive element identified by its numeric index from get_page_state.',
    parameters: {
      type: 'object',
      properties: {
        index: {
          type: 'integer',
          description: '1-based element index from get_page_state.',
        },
      },
      required: ['index'],
      additionalProperties: false,
    },
  },
  {
    name: 'type_text',
    description:
      'Type text into an input, textarea, or contenteditable element identified by its index from get_page_state.',
    parameters: {
      type: 'object',
      properties: {
        index: {
          type: 'integer',
          description: '1-based element index from get_page_state.',
        },
        text: {
          type: 'string',
          description: 'Text to enter into the element.',
        },
        clear: {
          type: 'boolean',
          description: 'Whether to clear existing text first (default true).',
        },
        press_enter: {
          type: 'boolean',
          description: 'Whether to press Enter / submit after typing (default false).',
        },
      },
      required: ['index', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'press_key',
    description:
      'Press a keyboard key (e.g., Enter, Escape, Tab, ArrowDown, ArrowUp, Backspace) on an optional element index or the currently focused element.',
    parameters: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description: 'Keyboard key name such as Enter, Escape, Tab, ArrowDown, ArrowUp, Backspace.',
        },
        index: {
          type: 'integer',
          description: 'Optional 1-based element index to focus before pressing the key.',
        },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'scroll',
    description: 'Scroll the current webpage vertically.',
    parameters: {
      type: 'object',
      properties: {
        direction: {
          type: 'string',
          enum: ['up', 'down', 'top', 'bottom'],
          description: 'Direction to scroll.',
        },
        amount: {
          type: 'integer',
          description: 'Pixels to scroll when direction is up or down (default 600).',
        },
      },
      required: ['direction'],
      additionalProperties: false,
    },
  },
  {
    name: 'select_option',
    description: 'Select an option in a <select> dropdown element by option value or visible label.',
    parameters: {
      type: 'object',
      properties: {
        index: {
          type: 'integer',
          description: '1-based <select> element index from get_page_state.',
        },
        value_or_label: {
          type: 'string',
          description: 'Option value attribute or visible option text.',
        },
      },
      required: ['index', 'value_or_label'],
      additionalProperties: false,
    },
  },
  {
    name: 'navigate',
    description:
      'Navigate the tab to an http/https URL or perform browser navigation (back, forward, reload).',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Target http:// or https:// URL to open.',
        },
        action: {
          type: 'string',
          enum: ['back', 'forward', 'reload'],
          description: 'Navigation action when url is not provided.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'extract_text',
    description:
      'Extract full visible text from the page or from a specific element index for deeper reading.',
    parameters: {
      type: 'object',
      properties: {
        index: {
          type: 'integer',
          description: 'Optional 1-based element index to extract text from. Omit for full page.',
        },
        max_chars: {
          type: 'integer',
          description: 'Maximum characters to return (default 8000).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wait',
    description: 'Wait for asynchronous UI updates or network rendering (100ms to 5000ms).',
    parameters: {
      type: 'object',
      properties: {
        ms: {
          type: 'integer',
          description: 'Duration in milliseconds (default 1000, range 100-5000).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_network_requests',
    description:
      'List network requests captured by the Chrome DevTools Network panel for the active tab. Requires DevTools (F12) to be open on that tab. Static assets (images, fonts, CSS, media) are hidden by default.',
    parameters: {
      type: 'object',
      properties: {
        url_filter: {
          type: 'string',
          description: 'Case-insensitive substring to filter request URLs.',
        },
        method: {
          type: 'string',
          description: 'HTTP method filter such as GET, POST, PUT, DELETE.',
        },
        status_filter: {
          type: 'string',
          description: 'Status filter: exact code (e.g. "200", "404"), class ("2xx", "4xx", "5xx"), or "error" (status 0 or >= 400).',
        },
        resource_type: {
          type: 'string',
          description: 'Resource type filter such as xhr, fetch, document, script, stylesheet, image, font, media, websocket.',
        },
        include_static: {
          type: 'boolean',
          description: 'Whether to include static assets (image, font, stylesheet, media). Default false.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of recent requests to return (default 30, max 100).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_network_request_detail',
    description:
      'Inspect full details of a specific captured network request returned by list_network_requests, including query parameters, headers, request body, timings, and response body. Sensitive headers (Cookie, Authorization, API keys) are redacted by default.',
    parameters: {
      type: 'object',
      properties: {
        request_id: {
          type: 'string',
          description: 'Request ID returned by list_network_requests (e.g. "req_12").',
        },
        max_body_chars: {
          type: 'integer',
          description: 'Maximum characters per request/response body to return (default 8000, range 500-30000).',
        },
      },
      required: ['request_id'],
      additionalProperties: false,
    },
  },
]

export function formatPageStateForLLM(snapshot: PageStateSnapshot): string {
  const header = [
    `URL: ${snapshot.url}`,
    `Title: ${snapshot.title || '(untitled)'}`,
    `Scroll: y=${snapshot.scrollY} / total=${snapshot.scrollHeight} (viewport=${snapshot.viewportHeight})`,
  ].join('\n')

  const elementsBlock =
    snapshot.elements.length === 0
      ? '(no visible interactive elements detected)'
      : snapshot.elements
          .map((el) => {
            const parts: string[] = [`[${el.index}]`]
            const tagDesc = el.type ? `${el.tag}[type=${el.type}]` : el.role ? `${el.tag}[role=${el.role}]` : el.tag
            parts.push(tagDesc)
            if (el.text) parts.push(`"${el.text}"`)
            if (el.placeholder) parts.push(`placeholder="${el.placeholder}"`)
            if (el.ariaLabel && el.ariaLabel !== el.text) parts.push(`aria="${el.ariaLabel}"`)
            if (el.value !== undefined) parts.push(`value="${el.value}"`)
            if (el.checked !== undefined) parts.push(`checked=${el.checked}`)
            if (el.disabled) parts.push('(disabled)')
            if (el.href) parts.push(`-> ${el.href}`)
            if (el.options && el.options.length > 0) parts.push(`options=[${el.options.join(' | ')}]`)
            if (!el.inViewport) parts.push('(offscreen)')
            return parts.join(' ')
          })
          .join('\n')

  return [
    header,
    '',
    `Interactive Elements (${snapshot.elements.length}):`,
    elementsBlock,
    '',
    'Visible Text Excerpt:',
    snapshot.textExcerpt || '(empty)',
  ].join('\n')
}

const SENSITIVE_CLICK_PATTERN =
  /(支付|付款|下单|提交订单|确认支付|立即购买|删除|注销|清空|销毁|发送邮件|转账|提现|\bpay\b|\bcheckout\b|\bpurchase\b|\bbuy now\b|\bplace order\b|\bsubmit payment\b|\bdelete\b|\bremove account\b|\bclose account\b|\bsend email\b|\btransfer\b)/i

export interface RiskAssessment {
  requiresConfirmation: boolean
  reason?: string
  targetLabel?: string
}

export function assessActionRisk(
  toolName: string,
  args: Record<string, unknown>,
  lastSnapshot: PageStateSnapshot | null
): RiskAssessment {
  if (!lastSnapshot) {
    return { requiresConfirmation: false }
  }

  const index = typeof args.index === 'number' ? args.index : Number(args.index)
  const targetElement = Number.isInteger(index)
    ? lastSnapshot.elements.find((el) => el.index === index)
    : undefined

  if (!targetElement) {
    return { requiresConfirmation: false }
  }

  const targetLabel =
    targetElement.text ||
    targetElement.ariaLabel ||
    targetElement.placeholder ||
    `${targetElement.tag}#${targetElement.index}`

  if (toolName === 'type_text' && targetElement.type === 'password') {
    return {
      requiresConfirmation: true,
      reason: 'password_input',
      targetLabel,
    }
  }

  if (toolName === 'click') {
    const labelText = [targetElement.text, targetElement.ariaLabel, targetElement.href]
      .filter(Boolean)
      .join(' ')
    if (SENSITIVE_CLICK_PATTERN.test(labelText)) {
      return {
        requiresConfirmation: true,
        reason: 'sensitive_click',
        targetLabel,
      }
    }
  }

  return { requiresConfirmation: false }
}

export interface ToolExecutionOutput {
  ok: boolean
  text: string
  summary: string
  snapshot?: PageStateSnapshot
  newTabId?: number
}

function formatActionFeedback(res: { message: string; url?: string; newTabId?: number }): string {
  const lines = [res.message]
  if (res.newTabId !== undefined) {
    lines.push('Switched active agent target to the newly opened tab. Call get_page_state to inspect the new page.')
  } else if (res.url) {
    lines.push(`Current URL: ${res.url}`)
  }
  return lines.join('\n')
}

function asInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10)
  }
  return undefined
}

export async function executeAgentTool(
  driver: BrowserDriver,
  tabId: number,
  toolName: string,
  args: Record<string, unknown>
): Promise<ToolExecutionOutput> {
  try {
    switch (toolName) {
      case 'get_page_state': {
        const snapshot = await driver.getPageState(tabId, {
          maxElements: asInteger(args.max_elements),
          maxTextChars: asInteger(args.max_text_chars),
        })
        return {
          ok: true,
          text: formatPageStateForLLM(snapshot),
          summary: `${snapshot.elements.length} elements · ${snapshot.title || snapshot.url}`,
          snapshot,
        }
      }

      case 'click': {
        const index = asInteger(args.index)
        if (!index || index < 1) {
          return { ok: false, text: 'Error: click requires a positive integer "index".', summary: 'Invalid index' }
        }
        const res = await driver.click(tabId, index)
        return {
          ok: res.ok,
          text: formatActionFeedback(res),
          summary: res.message,
          newTabId: res.newTabId,
        }
      }

      case 'type_text': {
        const index = asInteger(args.index)
        const text = typeof args.text === 'string' ? args.text : ''
        if (!index || index < 1) {
          return { ok: false, text: 'Error: type_text requires a positive integer "index".', summary: 'Invalid index' }
        }
        const res = await driver.typeText(tabId, index, text, {
          clear: typeof args.clear === 'boolean' ? args.clear : true,
          pressEnter: typeof args.press_enter === 'boolean' ? args.press_enter : false,
        })
        return {
          ok: res.ok,
          text: formatActionFeedback(res),
          summary: res.message,
          newTabId: res.newTabId,
        }
      }

      case 'press_key': {
        const key = typeof args.key === 'string' ? args.key.trim() : ''
        if (!key) {
          return { ok: false, text: 'Error: press_key requires a non-empty "key".', summary: 'Invalid key' }
        }
        const index = asInteger(args.index)
        const res = await driver.pressKey(tabId, key, index)
        return {
          ok: res.ok,
          text: formatActionFeedback(res),
          summary: res.message,
          newTabId: res.newTabId,
        }
      }

      case 'scroll': {
        const dir = args.direction
        if (dir !== 'up' && dir !== 'down' && dir !== 'top' && dir !== 'bottom') {
          return {
            ok: false,
            text: 'Error: scroll direction must be one of up, down, top, bottom.',
            summary: 'Invalid direction',
          }
        }
        const res = await driver.scroll(tabId, dir as ScrollDirection, asInteger(args.amount))
        return {
          ok: res.ok,
          text: res.message,
          summary: res.message,
        }
      }

      case 'select_option': {
        const index = asInteger(args.index)
        const valueOrLabel = typeof args.value_or_label === 'string' ? args.value_or_label : ''
        if (!index || index < 1 || !valueOrLabel) {
          return {
            ok: false,
            text: 'Error: select_option requires valid "index" and "value_or_label".',
            summary: 'Invalid arguments',
          }
        }
        const res = await driver.selectOption(tabId, index, valueOrLabel)
        return {
          ok: res.ok,
          text: res.message,
          summary: res.message,
        }
      }

      case 'navigate': {
        const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined
        const action =
          args.action === 'back' || args.action === 'forward' || args.action === 'reload'
            ? (args.action as NavigateAction)
            : undefined
        const res = await driver.navigate(tabId, { url, action })
        return {
          ok: res.ok,
          text: res.message,
          summary: res.message,
        }
      }

      case 'extract_text': {
        const res = await driver.extractText(tabId, {
          index: asInteger(args.index),
          maxChars: asInteger(args.max_chars),
        })
        return {
          ok: res.ok,
          text: res.message,
          summary: res.ok ? `Extracted ${res.data?.length ?? res.message.length} chars` : res.message,
        }
      }

      case 'wait': {
        const ms = asInteger(args.ms) ?? 1000
        const res = await driver.wait(tabId, ms)
        return {
          ok: res.ok,
          text: res.message,
          summary: res.message,
        }
      }

      case 'list_network_requests': {
        const res = await listDevToolsNetworkRequests(tabId, {
          urlFilter: typeof args.url_filter === 'string' ? args.url_filter : undefined,
          method: typeof args.method === 'string' ? args.method : undefined,
          statusFilter: typeof args.status_filter === 'string' ? args.status_filter : undefined,
          resourceType: typeof args.resource_type === 'string' ? args.resource_type : undefined,
          includeStatic: typeof args.include_static === 'boolean' ? args.include_static : false,
          limit: asInteger(args.limit),
        })
        return {
          ok: res.ok,
          text: formatNetworkListForLLM(res),
          summary: res.ok
            ? `Matched ${res.requests.length} / ${res.totalCaptured} requests`
            : 'DevTools not open',
        }
      }

      case 'get_network_request_detail': {
        const requestId = typeof args.request_id === 'string' ? args.request_id.trim() : ''
        if (!requestId) {
          return {
            ok: false,
            text: 'Error: get_network_request_detail requires a non-empty "request_id".',
            summary: 'Missing request_id',
          }
        }
        const res = await getDevToolsNetworkRequestDetail(tabId, {
          requestId,
          maxBodyChars: asInteger(args.max_body_chars),
          includeSensitiveHeaders: false,
        })
        return {
          ok: res.ok,
          text: formatNetworkDetailForLLM(res),
          summary: res.ok
            ? `${res.detail.method} ${res.detail.status} (${res.detail.id})`
            : res.error,
        }
      }

      default:
        return {
          ok: false,
          text: `Error: Unknown tool "${toolName}".`,
          summary: `Unknown tool: ${toolName}`,
        }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      text: `Error executing ${toolName}: ${message}`,
      summary: message,
    }
  }
}
