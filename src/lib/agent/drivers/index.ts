import type { BrowserDriver, BrowserDriverKind } from '../types'
import { ScriptingBrowserDriver } from './scriptingDriver'
import { CdpBrowserDriver } from './cdpDriver'

export { ScriptingBrowserDriver } from './scriptingDriver'
export { CdpBrowserDriver } from './cdpDriver'

export function createBrowserDriver(kind: BrowserDriverKind = 'scripting'): BrowserDriver {
  if (kind === 'cdp') {
    return new CdpBrowserDriver()
  }
  return new ScriptingBrowserDriver()
}
