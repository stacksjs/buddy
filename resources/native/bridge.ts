import type { NativeCraft } from '@stacksjs/stx/native'

export function craft(): NativeCraft { return (globalThis as unknown as { craft: NativeCraft }).craft }

export async function request<T>(path: string, data?: unknown): Promise<T> {
  const response = await fetch(craft().app.url + path, {
    credentials: 'include',
    redirect: 'error',
    ...(data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }),
  })
  const value = await response.json().catch(() => null) as { message?: string, error?: string } | null
  if (!response.ok) throw new Error(value?.message || value?.error || `Buddy could not finish this request (${response.status}).`)
  if (value === null) throw new Error('Buddy received an unexpected empty response from the local helper.')
  return value as T
}

export function openGitHub(url: string): void {
  const bridge = craft()
  if (!/^https:\/\/github\.com\//.test(url)) return
  if (typeof bridge.linking?.openURL === 'function')
    void bridge.linking.openURL(url)
  else if (typeof bridge.openURL === 'function')
    void bridge.openURL(url)
}

type ThemeColor = 'sidebar' | 'header' | 'body' | 'surface' | 'text' | 'muted' | 'line' | 'select' | 'accent' | 'subtle' | 'warning' | 'error' | 'success' | 'successFill' | 'errorFill' | 'warningFill' | 'merged' | 'mergedFill'

export function theme(dark: boolean): Record<ThemeColor, string> {
  return dark
    ? {
        sidebar: '#202124', header: '#252629', body: '#18191b', surface: '#212225',
        text: '#f0f1f3', muted: '#a5a8af', line: '#34363b', subtle: '#2b2d31',
        select: '#22374c', accent: '#8dc4ff',
        warning: '#edbe71', warningFill: '#33291a', error: '#ff9b95', errorFill: '#382320',
        success: '#72d393', successFill: '#1d3025', merged: '#c9a7fa', mergedFill: '#30253f',
      }
    : {
        sidebar: '#f4f5f7', header: '#f6f7f8', body: '#ffffff', surface: '#f7f8fa',
        text: '#20242b', muted: '#585f69', line: '#dfe1e5', subtle: '#e9ebef',
        select: '#e5effb', accent: '#0759ad',
        warning: '#78500e', warningFill: '#fff5db', error: '#a32a2a', errorFill: '#fff0ee',
        success: '#176a36', successFill: '#e7f5eb', merged: '#6d3caa', mergedFill: '#f3ebfd',
      }
}

export function valueOf(event: unknown): unknown {
  const value = event as { value?: unknown, text?: unknown, nativeEvent?: { value?: unknown, text?: unknown } } | null
  return value?.nativeEvent?.value ?? value?.nativeEvent?.text ?? value?.value ?? value?.text ?? event
}
