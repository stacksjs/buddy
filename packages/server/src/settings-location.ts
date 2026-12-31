export const settingsSections = [
  { id: 'general', label: 'General', icon: 'i-hugeicons-settings-02', keywords: 'default agent shell den' },
  { id: 'projects', label: 'Projects', icon: 'i-hugeicons-folder-02', keywords: 'folder repository clone scripts permissions restart usage limit resume continue' },
  { id: 'threads', label: 'Threads', icon: 'i-hugeicons-bubble-chat', keywords: 'permission permissions access mode supervised snooze worktree settle' },
  { id: 'chat', label: 'Chat', icon: 'i-hugeicons-message-01', keywords: 'composer enter send follow-up steer tool calls zen' },
  { id: 'diffs', label: 'Diffs', icon: 'i-hugeicons-git-branch', keywords: 'code review split unified changes' },
  { id: 'appearance', label: 'Appearance', icon: 'i-hugeicons-paint-brush-02', keywords: 'theme dark mode light mode system color font size terminal typography' },
  { id: 'notifications', label: 'Notifications', icon: 'i-hugeicons-notification-02', keywords: 'alerts sound' },
  { id: 'keybindings', label: 'Keyboard', icon: 'i-hugeicons-keyboard', keywords: 'keyboard shortcuts keybindings hotkeys' },
  { id: 'providers', label: 'Providers', icon: 'i-hugeicons-ai-chip', keywords: 'agents accounts log in login sign in api key usage limits resume continue compact claude codex' },
  { id: 'mcp', label: 'MCP servers', icon: 'i-hugeicons-plug-socket', keywords: 'tools connectors integrations model context protocol secrets tokens' },
  { id: 'browser', label: 'Browser profiles', icon: 'i-hugeicons-globe-02', keywords: 'preview cookies sign in private incognito clear site data development server' },
  { id: 'trackers', label: 'Issue trackers', icon: 'i-hugeicons-task-01', keywords: 'issues linear jira atlassian teams accounts api key tickets' },
  { id: 'access', label: 'Access', icon: 'i-hugeicons-shield-01', keywords: 'devices pairing phone remote https security outside agents mcp sign in claude code' },
  { id: 'environments', label: 'Environments', icon: 'i-hugeicons-computer', keywords: 'ssh remote host server rename name search threads across hosts' },
  { id: 'archived', label: 'Archive', icon: 'i-hugeicons-archive-02', keywords: 'archived threads history restore' },
  { id: 'maintenance', label: 'Maintenance', icon: 'i-hugeicons-wrench-01', keywords: 'recovery restart background activity keep awake sleep storage updates versions' },
  { id: 'about', label: 'About', icon: 'i-hugeicons-information-circle', keywords: 'version license feedback support diagnostics' },
] as const

export type SettingsSection = typeof settingsSections[number]['id']

export function settingsSection(pathname: string): SettingsSection | null {
  if (pathname === '/settings' || pathname === '/settings/') return 'general'
  return settingsSections.find(section => pathname === `/settings/${section.id}`)?.id ?? null
}

export function workspaceReturn(value: string | null): string {
  if (!value?.startsWith('/') || value.startsWith('//')) return '/'
  const base = 'http://harness.local'
  if (!URL.canParse(value, base)) return '/'
  const url = new URL(value, base)
  if (url.origin !== base || (url.pathname !== '/' && !/^\/s\/[1-9]\d*$/.test(url.pathname))) return '/'
  return url.pathname + url.search + url.hash
}

export interface SettingsMatch {
  id: string
  /** The setting that matched, when the section's own name did not. */
  setting?: string
}

/**
 * Sections for a search, best first: its name, then the settings inside it,
 * then words people use for it that it does not show.
 */
export function searchSettings(query: string, settings: Readonly<Record<string, readonly string[]>>): SettingsMatch[] {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean)
  const matches = (value: string) => words.every(word => value.toLowerCase().includes(word))
  return settingsSections.flatMap(({ id, label, keywords }) => {
    if (matches(label) || matches(id)) return [{ rank: 0, match: { id } }]
    const setting = settings[id]?.find(matches)
    if (setting) return [{ rank: 1, match: { id, setting } }]
    return matches(keywords) ? [{ rank: 2, match: { id } }] : []
  }).sort((a, b) => a.rank - b.rank).map(({ match }) => match)
}
