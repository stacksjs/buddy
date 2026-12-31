import type { Browser, BrowserType, LaunchOptions } from 'playwright-core'

/**
 * Start a browser for a check. `HARNESS_BROWSER_PATH` names a Chromium that
 * is already installed, for a machine without Playwright's own.
 */
export function launchBrowser(engine: BrowserType, options: LaunchOptions = {}): Promise<Browser> {
  const executablePath = engine.name() === 'chromium' ? process.env.HARNESS_BROWSER_PATH : undefined
  return engine.launch({ ...options, ...(executablePath ? { executablePath } : {}) })
}
