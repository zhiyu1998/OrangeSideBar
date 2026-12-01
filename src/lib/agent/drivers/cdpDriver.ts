import type {
  ActionResult,
  BrowserDriver,
  NavigateAction,
  PageStateSnapshot,
  ScrollDirection,
} from '../types'

/**
 * Reserved CDP (chrome.debugger) driver stub for V2.
 *
 * Future implementation plan:
 * - Add `"debugger"` to `optional_permissions` in manifest.config.ts and request at runtime.
 * - `attach(tabId)`: `chrome.debugger.attach({ tabId }, '1.3')` + enable Page/DOM/Accessibility domains.
 * - `getPageState`: query `Accessibility.getFullAXTree` / `DOMSnapshot` with node backendNodeId mapping.
 * - `click` / `typeText` / `pressKey` / `scroll`: dispatch trusted CDP `Input.dispatchMouseEvent`,
 *   `Input.insertText`, `Input.dispatchKeyEvent`, and `Runtime.evaluate`.
 * - `detach(tabId)`: `chrome.debugger.detach({ tabId })` and listen to `chrome.debugger.onDetach`.
 */
export class CdpBrowserDriver implements BrowserDriver {
  readonly kind = 'cdp' as const

  private notImplemented(): never {
    throw new Error(
      'CDP browser driver (chrome.debugger) is reserved for a future release. Use the scripting driver in V1.'
    )
  }

  async attach(_tabId: number): Promise<void> {
    this.notImplemented()
  }

  async detach(_tabId: number): Promise<void> {
    // No-op until CDP attach is implemented
  }

  async getPageState(
    _tabId: number,
    _options?: { maxElements?: number; maxTextChars?: number }
  ): Promise<PageStateSnapshot> {
    this.notImplemented()
  }

  async click(_tabId: number, _index: number): Promise<ActionResult> {
    this.notImplemented()
  }

  async typeText(
    _tabId: number,
    _index: number,
    _text: string,
    _options?: { clear?: boolean; pressEnter?: boolean }
  ): Promise<ActionResult> {
    this.notImplemented()
  }

  async pressKey(_tabId: number, _key: string, _index?: number): Promise<ActionResult> {
    this.notImplemented()
  }

  async scroll(_tabId: number, _direction: ScrollDirection, _amount?: number): Promise<ActionResult> {
    this.notImplemented()
  }

  async selectOption(_tabId: number, _index: number, _valueOrLabel: string): Promise<ActionResult> {
    this.notImplemented()
  }

  async navigate(
    _tabId: number,
    _options: { url?: string; action?: NavigateAction }
  ): Promise<ActionResult> {
    this.notImplemented()
  }

  async extractText(
    _tabId: number,
    _options?: { index?: number; maxChars?: number }
  ): Promise<ActionResult> {
    this.notImplemented()
  }

  async wait(_tabId: number, _ms: number): Promise<ActionResult> {
    this.notImplemented()
  }
}
