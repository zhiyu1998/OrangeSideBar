import type {
  ActionResult,
  BrowserDriver,
  NavigateAction,
  PageStateSnapshot,
  ScrollDirection,
} from '../types'

const RESTRICTED_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'edge://',
  'about:',
  'view-source:',
  'devtools://',
]

function isRestrictedUrl(url: string): boolean {
  const lower = url.toLowerCase()
  if (RESTRICTED_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return true
  }
  return (
    lower.startsWith('https://chromewebstore.google.com') ||
    lower.startsWith('https://chrome.google.com/webstore')
  )
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function assertInjectableTab(tabId: number): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.get(tabId)
  const url = tab.url || tab.pendingUrl || ''
  if (!url) {
    throw new Error('Target tab has no accessible URL.')
  }
  if (isRestrictedUrl(url)) {
    throw new Error(`Cannot automate restricted browser page: ${url}`)
  }
  return tab
}

async function waitForTabLoad(tabId: number, timeoutMs = 6000): Promise<chrome.tabs.Tab | null> {
  try {
    const current = await chrome.tabs.get(tabId)
    if (current.status === 'complete') {
      return current
    }
  } catch {
    return null
  }

  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      cleanup()
      void chrome.tabs.get(tabId).then(resolve, () => resolve(null))
    }, timeoutMs)

    const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
      if (updatedTabId !== tabId) return
      if (changeInfo.status === 'complete') {
        cleanup()
        resolve(tab)
      }
    }

    const onRemoved = (removedTabId: number) => {
      if (removedTabId !== tabId) return
      cleanup()
      resolve(null)
    }

    const cleanup = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.tabs.onRemoved.removeListener(onRemoved)
    }

    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.onRemoved.addListener(onRemoved)
  })
}

async function settleAfterAction(tabId: number, delayMs = 350): Promise<chrome.tabs.Tab | null> {
  await sleep(delayMs)
  try {
    const tab = await chrome.tabs.get(tabId)
    if (tab.status === 'loading') {
      return await waitForTabLoad(tabId, 6000)
    }
    return tab
  } catch {
    return null
  }
}

async function settleActionWithNewTabTracking(
  tabId: number,
  runAction: () => Promise<ActionResult>,
  delayMs = 350
): Promise<ActionResult> {
  let sourceWindowId: number | undefined
  try {
    const sourceTab = await chrome.tabs.get(tabId)
    sourceWindowId = sourceTab.windowId
  } catch {
    // Ignore if tab lookup fails before action
  }

  let openedTabId: number | null = null
  const onCreated = (createdTab: chrome.tabs.Tab) => {
    if (createdTab.id == null || createdTab.id === tabId) return
    if (createdTab.openerTabId !== tabId) return
    if (sourceWindowId !== undefined && createdTab.windowId !== sourceWindowId) return
    openedTabId = createdTab.id
  }

  chrome.tabs.onCreated.addListener(onCreated)
  let res: ActionResult
  try {
    res = await runAction()
    if (!res.ok) {
      return res
    }
    await sleep(delayMs)
  } finally {
    chrome.tabs.onCreated.removeListener(onCreated)
  }

  if (openedTabId !== null) {
    const loaded = await waitForTabLoad(openedTabId, 6000)
    const targetUrl = loaded?.url || loaded?.pendingUrl
    return {
      ...res,
      newTabId: openedTabId,
      url: targetUrl,
      title: loaded?.title,
      message: targetUrl ? `${res.message} (opened new tab: ${targetUrl})` : `${res.message} (opened new tab)`,
    }
  }

  const updatedTab = await settleAfterAction(tabId, 0)
  return {
    ...res,
    url: updatedTab?.url,
    title: updatedTab?.title,
  }
}

export class ScriptingBrowserDriver implements BrowserDriver {
  readonly kind = 'scripting' as const

  async attach(tabId: number): Promise<void> {
    await assertInjectableTab(tabId)
  }

  async detach(tabId: number): Promise<void> {
    try {
      const tab = await chrome.tabs.get(tabId)
      const url = tab.url || ''
      if (!url || isRestrictedUrl(url)) return

      await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          document.querySelectorAll('[data-osb-agent-id]').forEach((el) => {
            el.removeAttribute('data-osb-agent-id')
          })
        },
      })
    } catch {
      // Ignore closed tabs or navigated restricted pages during cleanup
    }
  }

  async getPageState(
    tabId: number,
    options?: { maxElements?: number; maxTextChars?: number }
  ): Promise<PageStateSnapshot> {
    await assertInjectableTab(tabId)

    const maxElements = Math.min(Math.max(options?.maxElements ?? 100, 10), 200)
    const maxTextChars = Math.min(Math.max(options?.maxTextChars ?? 2500, 300), 8000)

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [maxElements, maxTextChars],
      func: (limitElements: number, limitTextChars: number) => {
        document.querySelectorAll('[data-osb-agent-id]').forEach((node) => {
          node.removeAttribute('data-osb-agent-id')
        })

        const selector = [
          'a[href]',
          'button',
          'input:not([type="hidden"])',
          'textarea',
          'select',
          '[role="button"]',
          '[role="link"]',
          '[role="textbox"]',
          '[role="searchbox"]',
          '[role="combobox"]',
          '[role="checkbox"]',
          '[role="radio"]',
          '[role="tab"]',
          '[role="menuitem"]',
          '[role="option"]',
          '[role="switch"]',
          '[contenteditable="true"]',
          '[contenteditable=""]',
          'summary',
        ].join(',')

        const vw = window.innerWidth || document.documentElement.clientWidth || 1280
        const vh = window.innerHeight || document.documentElement.clientHeight || 800

        const isVisible = (el: Element): boolean => {
          const style = window.getComputedStyle(el)
          if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.opacity === '0'
          ) {
            return false
          }
          const rect = el.getBoundingClientRect()
          return rect.width > 1 && rect.height > 1
        }

        const isInViewport = (el: Element): boolean => {
          const rect = el.getBoundingClientRect()
          return rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw
        }

        const normalizeText = (value: string | null | undefined, maxLen = 100): string => {
          if (!value) return ''
          const compact = value.replace(/\s+/g, ' ').trim()
          return compact.length > maxLen ? `${compact.slice(0, maxLen)}...` : compact
        }

        const rawNodes = Array.from(document.querySelectorAll(selector)).filter((el) => isVisible(el))

        const isControlElement = (el: Element): boolean => {
          const tag = el.tagName.toLowerCase()
          if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button') {
            return true
          }
          if (el instanceof HTMLElement && el.isContentEditable) {
            return true
          }
          const role = el.getAttribute('role')
          return (
            role === 'button' ||
            role === 'textbox' ||
            role === 'searchbox' ||
            role === 'combobox'
          )
        }

        const inViewControls: Element[] = []
        const inViewOthers: Element[] = []
        const outViewControls: Element[] = []
        const outViewOthers: Element[] = []

        for (const el of rawNodes) {
          const inView = isInViewport(el)
          const isControl = isControlElement(el)
          if (inView && isControl) {
            inViewControls.push(el)
          } else if (inView) {
            inViewOthers.push(el)
          } else if (isControl) {
            outViewControls.push(el)
          } else {
            outViewOthers.push(el)
          }
        }

        const ordered = [
          ...inViewControls,
          ...inViewOthers,
          ...outViewControls,
          ...outViewOthers,
        ].slice(0, limitElements)
        const elements = ordered.map((el, idx) => {
          const index = idx + 1
          el.setAttribute('data-osb-agent-id', String(index))

          const tag = el.tagName.toLowerCase()
          const role = el.getAttribute('role') || undefined
          const ariaLabel = normalizeText(el.getAttribute('aria-label'), 80) || undefined

          let inputType: string | undefined
          let placeholder: string | undefined
          let value: string | undefined
          let checked: boolean | undefined
          let disabled: boolean | undefined
          let optionsList: string[] | undefined
          let href: string | undefined

          if (el instanceof HTMLInputElement) {
            inputType = (el.type || 'text').toLowerCase()
            placeholder = normalizeText(el.placeholder, 80) || undefined
            disabled = el.disabled
            if (inputType === 'checkbox' || inputType === 'radio') {
              checked = el.checked
            } else if (inputType === 'password') {
              value = el.value ? '[REDACTED]' : ''
            } else {
              value = normalizeText(el.value, 80) || undefined
            }
          } else if (el instanceof HTMLTextAreaElement) {
            placeholder = normalizeText(el.placeholder, 80) || undefined
            disabled = el.disabled
            value = normalizeText(el.value, 80) || undefined
          } else if (el instanceof HTMLSelectElement) {
            disabled = el.disabled
            const selected = el.options[el.selectedIndex]
            value = normalizeText(selected?.text || el.value, 60) || undefined
            optionsList = Array.from(el.options)
              .slice(0, 12)
              .map((opt) => normalizeText(opt.text || opt.value, 40))
              .filter(Boolean)
          } else if (el instanceof HTMLButtonElement) {
            disabled = el.disabled
          } else if (el instanceof HTMLAnchorElement) {
            href = normalizeText(el.getAttribute('href'), 120) || undefined
          } else if (el instanceof HTMLElement && el.isContentEditable) {
            value = normalizeText(el.innerText, 80) || undefined
          }

          if (el.getAttribute('aria-disabled') === 'true') {
            disabled = true
          }

          let text = ''
          if (el instanceof HTMLInputElement && (inputType === 'button' || inputType === 'submit' || inputType === 'reset')) {
            text = normalizeText(el.value, 80)
          } else if (tag !== 'select') {
            text = normalizeText((el as HTMLElement).innerText || el.textContent, 80)
          }
          if (!text && ariaLabel) {
            text = ariaLabel
          }
          if (!text && el.getAttribute('title')) {
            text = normalizeText(el.getAttribute('title'), 80)
          }

          return {
            index,
            tag,
            role,
            type: inputType,
            text,
            ariaLabel,
            placeholder,
            href,
            value,
            checked,
            disabled: disabled || undefined,
            inViewport: isInViewport(el),
            options: optionsList,
          }
        })

        const rawBodyText = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim()
        const textExcerpt =
          rawBodyText.length > limitTextChars
            ? `${rawBodyText.slice(0, limitTextChars)}\n...[truncated]`
            : rawBodyText

        return {
          url: window.location.href,
          title: document.title,
          scrollY: Math.round(window.scrollY || document.documentElement.scrollTop || 0),
          scrollHeight: Math.round(document.documentElement.scrollHeight || 0),
          viewportHeight: Math.round(vh),
          elements,
          textExcerpt,
        }
      },
    })

    const snapshot = results[0]?.result as PageStateSnapshot | undefined
    if (!snapshot) {
      throw new Error('Failed to capture page state.')
    }
    return snapshot
  }

  async click(tabId: number, index: number): Promise<ActionResult> {
    await assertInjectableTab(tabId)

    return await settleActionWithNewTabTracking(
      tabId,
      async () => {
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          args: [index],
          func: (targetIndex: number) => {
            const el = document.querySelector(`[data-osb-agent-id="${targetIndex}"]`)
            if (!el || !(el instanceof HTMLElement)) {
              return {
                ok: false,
                message: `Element [${targetIndex}] not found. Call get_page_state to refresh element indices.`,
              }
            }

            if (
              (el instanceof HTMLButtonElement ||
                el instanceof HTMLInputElement ||
                el instanceof HTMLSelectElement ||
                el instanceof HTMLTextAreaElement) &&
              el.disabled
            ) {
              return { ok: false, message: `Element [${targetIndex}] is disabled.` }
            }
            if (el.getAttribute('aria-disabled') === 'true') {
              return { ok: false, message: `Element [${targetIndex}] is disabled.` }
            }

            el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' })
            const rect = el.getBoundingClientRect()
            const clientX = Math.round(rect.left + rect.width / 2)
            const clientY = Math.round(rect.top + rect.height / 2)
            const eventInit: MouseEventInit = {
              bubbles: true,
              cancelable: true,
              view: window,
              clientX,
              clientY,
            }

            el.dispatchEvent(new PointerEvent('pointerdown', eventInit))
            el.dispatchEvent(new MouseEvent('mousedown', eventInit))
            if (typeof el.focus === 'function') {
              el.focus({ preventScroll: true })
            }
            el.dispatchEvent(new PointerEvent('pointerup', eventInit))
            el.dispatchEvent(new MouseEvent('mouseup', eventInit))
            el.click()

            const label =
              (el.innerText || el.getAttribute('aria-label') || el.getAttribute('value') || el.tagName)
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 60)

            return {
              ok: true,
              message: `Clicked [${targetIndex}] ${label || el.tagName.toLowerCase()}`,
            }
          },
        })

        return (results[0]?.result as ActionResult | undefined) ?? {
          ok: false,
          message: `Failed to click element [${index}].`,
        }
      },
      350
    )
  }

  async typeText(
    tabId: number,
    index: number,
    text: string,
    options?: { clear?: boolean; pressEnter?: boolean }
  ): Promise<ActionResult> {
    await assertInjectableTab(tabId)
    const clear = options?.clear ?? true
    const pressEnter = options?.pressEnter ?? false

    const runType = async (): Promise<ActionResult> => {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        args: [index, text, clear, pressEnter],
        func: (targetIndex: number, valueText: string, shouldClear: boolean, shouldEnter: boolean) => {
          const el = document.querySelector(`[data-osb-agent-id="${targetIndex}"]`)
          if (!el || !(el instanceof HTMLElement)) {
            return {
              ok: false,
              message: `Element [${targetIndex}] not found. Call get_page_state to refresh element indices.`,
            }
          }

          if (
            (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
            (el.disabled || el.readOnly)
          ) {
            return { ok: false, message: `Input [${targetIndex}] is disabled or readonly.` }
          }

          el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' })
          el.focus({ preventScroll: true })

          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            const proto =
              el instanceof HTMLTextAreaElement
                ? HTMLTextAreaElement.prototype
                : HTMLInputElement.prototype
            const descriptor = Object.getOwnPropertyDescriptor(proto, 'value')
            const nextValue = shouldClear ? valueText : `${el.value}${valueText}`

            if (descriptor?.set) {
              descriptor.set.call(el, nextValue)
            } else {
              el.value = nextValue
            }

            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: valueText }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          } else if (el.isContentEditable) {
            if (shouldClear) {
              document.execCommand('selectAll', false)
            }
            const inserted = document.execCommand('insertText', false, valueText)
            if (!inserted) {
              el.textContent = shouldClear ? valueText : `${el.textContent || ''}${valueText}`
              el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: valueText }))
            }
          } else {
            return {
              ok: false,
              message: `Element [${targetIndex}] (${el.tagName.toLowerCase()}) is not a text input.`,
            }
          }

          if (shouldEnter) {
            const keyInit: KeyboardEventInit = {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
            }
            el.dispatchEvent(new KeyboardEvent('keydown', keyInit))
            el.dispatchEvent(new KeyboardEvent('keypress', keyInit))
            el.dispatchEvent(new KeyboardEvent('keyup', keyInit))

            const form = el.closest('form')
            if (form && typeof form.requestSubmit === 'function') {
              try {
                form.requestSubmit()
              } catch {
                // Ignore invalid form state
              }
            }
          }

          const isPassword = el instanceof HTMLInputElement && el.type.toLowerCase() === 'password'
          const displayValue = isPassword ? '[REDACTED]' : valueText.slice(0, 40)
          return {
            ok: true,
            message: `Typed "${displayValue}" into [${targetIndex}]${shouldEnter ? ' and pressed Enter' : ''}`,
          }
        },
      })

      return (results[0]?.result as ActionResult | undefined) ?? {
        ok: false,
        message: `Failed to type into element [${index}].`,
      }
    }

    if (pressEnter) {
      return await settleActionWithNewTabTracking(tabId, runType, 450)
    }

    const res = await runType()
    if (!res.ok) return res
    const updatedTab = await settleAfterAction(tabId, 150)
    return {
      ...res,
      url: updatedTab?.url,
      title: updatedTab?.title,
    }
  }

  async pressKey(tabId: number, key: string, index?: number): Promise<ActionResult> {
    await assertInjectableTab(tabId)

    const runKey = async (): Promise<ActionResult> => {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        args: [key, index ?? null],
        func: (rawKey: string, targetIndex: number | null) => {
          let target: Element | null = null
          if (targetIndex !== null) {
            target = document.querySelector(`[data-osb-agent-id="${targetIndex}"]`)
            if (!target) {
              return { ok: false, message: `Element [${targetIndex}] not found.` }
            }
            if (target instanceof HTMLElement) {
              target.focus({ preventScroll: true })
            }
          } else {
            target = document.activeElement || document.body
          }

          const keyCodeMap: Record<string, { code: string; keyCode: number }> = {
            Enter: { code: 'Enter', keyCode: 13 },
            Escape: { code: 'Escape', keyCode: 27 },
            Tab: { code: 'Tab', keyCode: 9 },
            Backspace: { code: 'Backspace', keyCode: 8 },
            ArrowDown: { code: 'ArrowDown', keyCode: 40 },
            ArrowUp: { code: 'ArrowUp', keyCode: 38 },
            ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
            ArrowRight: { code: 'ArrowRight', keyCode: 39 },
            ' ': { code: 'Space', keyCode: 32 },
            Space: { code: 'Space', keyCode: 32 },
          }

          const normalizedKey = rawKey === 'Space' ? ' ' : rawKey
          const meta = keyCodeMap[rawKey] || {
            code: normalizedKey.length === 1 ? `Key${normalizedKey.toUpperCase()}` : normalizedKey,
            keyCode: normalizedKey.length === 1 ? normalizedKey.toUpperCase().charCodeAt(0) : 0,
          }

          const init: KeyboardEventInit = {
            key: normalizedKey,
            code: meta.code,
            keyCode: meta.keyCode,
            which: meta.keyCode,
            bubbles: true,
            cancelable: true,
          }

          target.dispatchEvent(new KeyboardEvent('keydown', init))
          target.dispatchEvent(new KeyboardEvent('keypress', init))
          target.dispatchEvent(new KeyboardEvent('keyup', init))

          if (normalizedKey === 'Enter' && target instanceof HTMLElement) {
            const form = target.closest('form')
            if (form && typeof form.requestSubmit === 'function') {
              try {
                form.requestSubmit()
              } catch {
                // Ignore
              }
            }
          }

          return { ok: true, message: `Pressed key "${rawKey}"` }
        },
      })

      return (results[0]?.result as ActionResult | undefined) ?? {
        ok: false,
        message: `Failed to press key "${key}".`,
      }
    }

    if (key === 'Enter') {
      return await settleActionWithNewTabTracking(tabId, runKey, 350)
    }

    const res = await runKey()
    if (!res.ok) return res
    const updatedTab = await settleAfterAction(tabId, 250)
    return {
      ...res,
      url: updatedTab?.url,
      title: updatedTab?.title,
    }
  }

  async scroll(tabId: number, direction: ScrollDirection, amount?: number): Promise<ActionResult> {
    await assertInjectableTab(tabId)
    const pixelAmount = Math.min(Math.max(amount ?? 600, 100), 4000)

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [direction, pixelAmount],
      func: (dir: string, px: number) => {
        const doc = document.documentElement
        const scrollHeight = doc.scrollHeight || document.body.scrollHeight || 0
        const viewportHeight = window.innerHeight || doc.clientHeight || 800

        if (dir === 'top') {
          window.scrollTo({ top: 0, behavior: 'instant' })
        } else if (dir === 'bottom') {
          window.scrollTo({ top: scrollHeight, behavior: 'instant' })
        } else if (dir === 'up') {
          window.scrollBy({ top: -px, behavior: 'instant' })
        } else {
          window.scrollBy({ top: px, behavior: 'instant' })
        }

        const scrollY = Math.round(window.scrollY || doc.scrollTop || 0)
        const atTop = scrollY <= 2
        const atBottom = scrollY + viewportHeight >= scrollHeight - 2

        return {
          ok: true,
          message: `Scrolled ${dir} (scrollY=${scrollY}/${scrollHeight}, atTop=${atTop}, atBottom=${atBottom})`,
          data: { scrollY, scrollHeight, viewportHeight, atTop, atBottom },
        }
      },
    })

    await sleep(150)
    return (results[0]?.result as ActionResult | undefined) ?? {
      ok: false,
      message: 'Failed to scroll page.',
    }
  }

  async selectOption(tabId: number, index: number, valueOrLabel: string): Promise<ActionResult> {
    await assertInjectableTab(tabId)

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [index, valueOrLabel],
      func: (targetIndex: number, query: string) => {
        const el = document.querySelector(`[data-osb-agent-id="${targetIndex}"]`)
        if (!el || !(el instanceof HTMLSelectElement)) {
          return {
            ok: false,
            message: `Element [${targetIndex}] is not a <select> dropdown.`,
          }
        }

        if (el.disabled) {
          return { ok: false, message: `Select [${targetIndex}] is disabled.` }
        }

        const options = Array.from(el.options)
        const normalizedQuery = query.trim().toLowerCase()
        const match =
          options.find((opt) => opt.value === query) ||
          options.find((opt) => opt.text.trim().toLowerCase() === normalizedQuery) ||
          options.find((opt) => opt.text.trim().toLowerCase().includes(normalizedQuery))

        if (!match) {
          const available = options
            .slice(0, 12)
            .map((opt) => opt.text.trim() || opt.value)
            .join(', ')
          return {
            ok: false,
            message: `Option "${query}" not found in [${targetIndex}]. Available: ${available}`,
          }
        }

        const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')
        if (descriptor?.set) {
          descriptor.set.call(el, match.value)
        } else {
          el.value = match.value
        }

        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))

        return {
          ok: true,
          message: `Selected "${match.text.trim() || match.value}" on [${targetIndex}]`,
        }
      },
    })

    const res = results[0]?.result as ActionResult | undefined
    if (!res) {
      return { ok: false, message: `Failed to select option on [${index}].` }
    }
    if (!res.ok) return res

    const updatedTab = await settleAfterAction(tabId, 200)
    return {
      ...res,
      url: updatedTab?.url,
      title: updatedTab?.title,
    }
  }

  async navigate(
    tabId: number,
    options: { url?: string; action?: NavigateAction }
  ): Promise<ActionResult> {
    if (options.url) {
      let parsed: URL
      try {
        parsed = new URL(options.url)
      } catch {
        return { ok: false, message: `Invalid URL: ${options.url}` }
      }

      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {
          ok: false,
          message: `Blocked unsafe protocol "${parsed.protocol}". Only http:// and https:// URLs are allowed.`,
        }
      }

      await chrome.tabs.update(tabId, { url: parsed.toString() })
      const loaded = await waitForTabLoad(tabId, 8000)
      return {
        ok: true,
        message: `Navigated to ${loaded?.url || parsed.toString()}`,
        url: loaded?.url || parsed.toString(),
        title: loaded?.title,
      }
    }

    if (options.action === 'back') {
      await chrome.tabs.goBack(tabId)
    } else if (options.action === 'forward') {
      await chrome.tabs.goForward(tabId)
    } else if (options.action === 'reload') {
      await chrome.tabs.reload(tabId)
    } else {
      return { ok: false, message: 'Either url or action (back/forward/reload) is required.' }
    }

    const loaded = await settleAfterAction(tabId, 350)
    return {
      ok: true,
      message: `Executed navigation action: ${options.action}`,
      url: loaded?.url,
      title: loaded?.title,
    }
  }

  async extractText(
    tabId: number,
    options?: { index?: number; maxChars?: number }
  ): Promise<ActionResult> {
    await assertInjectableTab(tabId)
    const maxChars = Math.min(Math.max(options?.maxChars ?? 8000, 500), 20000)

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [options?.index ?? null, maxChars],
      func: (targetIndex: number | null, limit: number) => {
        const root =
          targetIndex !== null
            ? document.querySelector(`[data-osb-agent-id="${targetIndex}"]`)
            : document.body

        if (!root) {
          return {
            ok: false,
            message: `Element [${targetIndex}] not found.`,
          }
        }

        const raw = ((root as HTMLElement).innerText || root.textContent || '')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
        const text = raw.length > limit ? `${raw.slice(0, limit)}\n...[truncated]` : raw

        return {
          ok: true,
          message: text || '(empty)',
          data: { length: raw.length },
        }
      },
    })

    return (results[0]?.result as ActionResult | undefined) ?? {
      ok: false,
      message: 'Failed to extract text.',
    }
  }

  async wait(tabId: number, ms: number): Promise<ActionResult> {
    const duration = Math.min(Math.max(ms || 1000, 100), 5000)
    await sleep(duration)
    try {
      const tab = await chrome.tabs.get(tabId)
      return {
        ok: true,
        message: `Waited ${duration}ms`,
        url: tab.url,
        title: tab.title,
      }
    } catch {
      return { ok: true, message: `Waited ${duration}ms` }
    }
  }
}
