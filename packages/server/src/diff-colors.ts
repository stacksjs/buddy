const cookieName = 'harness_diff_colors'

export type DiffColorScheme = 'red-green' | 'blue-orange'

/** The preference is sent to the host so both pages can render it on first paint. */
export function diffColorSchemeFromCookie(cookie: string | null): DiffColorScheme {
  const alternate = cookie?.split(';').some(value => value.trim() === `${cookieName}=blue-orange`)
  return alternate ? 'blue-orange' : 'red-green'
}

export function writeDiffColorScheme(document: Document, scheme: DiffColorScheme): void {
  const value = scheme === 'blue-orange' ? 'blue-orange' : 'red-green'
  const secure = document.location.protocol === 'https:' ? '; Secure' : ''
  try { document.cookie = `${cookieName}=${value}; Path=/; SameSite=Lax; Max-Age=31536000${secure}` }
  catch { /* The current view can still apply the preference if storage is unavailable. */ }
}
