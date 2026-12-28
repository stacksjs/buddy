/**
 * Background host service unit generation for macOS launchd and Linux systemd.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface ServiceDefinitionOptions {
  platform?: NodeJS.Platform
  label?: string
  workingDirectory: string
  bunPath: string
  port?: number
  host?: string
  logDir?: string
  home?: string
}

export interface GeneratedServiceUnit {
  platform: 'darwin' | 'linux'
  path: string
  content: string
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function generateBackgroundService(options: ServiceDefinitionOptions): GeneratedServiceUnit {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  // Buddy was called Harness. A service installed then keeps its name, so the
  // same one is updated and removed rather than a second host started beside it.
  const installedBefore = (path: string) => existsSync(join(home, path))
  const label = options.label ?? (installedBefore('Library/LaunchAgents/com.stacksjs.harness.plist') ? 'com.stacksjs.harness' : 'sh.buddy.host')
  const port = options.port ?? 3948
  const host = options.host ?? '127.0.0.1'
  const logDir = options.logDir ?? join(home, '.harness', 'logs')

  if (platform === 'darwin') {
    const plistPath = join(home, 'Library', 'LaunchAgents', `${label}.plist`)
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>WorkingDirectory</key>
  <string>${escapeXml(options.workingDirectory)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(options.bunPath)}</string>
    <string>./buddy</string>
    <string>host:serve</string>
    <string>--host</string>
    <string>${escapeXml(host)}</string>
    <string>--port</string>
    <string>${port}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(join(logDir, 'buddy.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(join(logDir, 'buddy.err.log'))}</string>
</dict>
</plist>
`
    return { platform: 'darwin', path: plistPath, content }
  }

  const unitName = installedBefore('.config/systemd/user/harness.service') ? 'harness.service' : 'buddy.service'
  const unitPath = join(home, '.config', 'systemd', 'user', unitName)
  const content = `[Unit]
Description=Buddy Host Server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${options.workingDirectory}
ExecStart=${options.bunPath} ./buddy host:serve --host ${host} --port ${port}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`
  return { platform: 'linux', path: unitPath, content }
}
