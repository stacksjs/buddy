/**
 * Localhost listening dev-server port auto-discovery for the Preview panel.
 *
 * Parses listening TCP sockets from macOS `lsof` or Linux `ss`, classifies
 * common web dev servers, and returns one-click preview URLs while excluding
 * Harness's own server port and non-HTTP database/cache ports.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

export interface DiscoveredDevPort {
  port: number
  host: string
  url: string
  pid: number | null
  processName: string
  label: string
  likelyHttp: boolean
}

const KNOWN_PORTS: Readonly<Record<number, { label: string, likelyHttp: boolean }>> = {
  3000: { label: 'App Server (3000)', likelyHttp: true },
  3001: { label: 'App Server (3001)', likelyHttp: true },
  3333: { label: 'Stacks / Adonis (3333)', likelyHttp: true },
  4000: { label: 'Dev Server (4000)', likelyHttp: true },
  4173: { label: 'Vite Preview (4173)', likelyHttp: true },
  4321: { label: 'Astro (4321)', likelyHttp: true },
  5173: { label: 'Vite (5173)', likelyHttp: true },
  5174: { label: 'Vite (5174)', likelyHttp: true },
  5432: { label: 'PostgreSQL', likelyHttp: false },
  6006: { label: 'Storybook (6006)', likelyHttp: true },
  6379: { label: 'Redis', likelyHttp: false },
  8000: { label: 'HTTP Server (8000)', likelyHttp: true },
  8080: { label: 'HTTP Server (8080)', likelyHttp: true },
  8787: { label: 'Wrangler / Workers (8787)', likelyHttp: true },
  8888: { label: 'Jupyter / Dev (8888)', likelyHttp: true },
  9000: { label: 'Dev Server (9000)', likelyHttp: true },
}

const NON_HTTP_PROCS = new Set(['postgres', 'mysqld', 'redis-server', 'valkey-server', 'mongod', 'memcached', 'sshd', 'cupsd', 'rapportd', 'controlcenter'])

export function classifyListeningPort(port: number, processName: string): { label: string, likelyHttp: boolean } {
  const proc = processName.trim().toLowerCase()
  if (NON_HTTP_PROCS.has(proc)) {
    return { label: `${processName} (${port})`, likelyHttp: false }
  }
  const known = KNOWN_PORTS[port]
  if (known) return known
  const likelyHttp = port >= 1024 && port !== 5432 && port !== 3306 && port !== 6379 && port !== 27017
  return {
    label: processName ? `${processName} (${port})` : `Local Server (${port})`,
    likelyHttp,
  }
}

/** Parse macOS/BSD `lsof -nP -iTCP -sTCP:LISTEN` output. */
export function parseLsofListeners(output: string, excludePorts: ReadonlySet<number> = new Set()): DiscoveredDevPort[] {
  const byPort = new Map<number, DiscoveredDevPort>()
  for (const line of output.split(/\r?\n/u)) {
    if (!line || line.startsWith('COMMAND')) continue
    const match = /^(\S+)\s+(\d+)\s+.*\sTCP\s+(\S+)\s+\(LISTEN\)/u.exec(line)
    if (!match) continue
    const processName = match[1]!
    const pid = Number(match[2])
    const addr = match[3]!
    const lastColon = addr.lastIndexOf(':')
    if (lastColon < 0) continue
    const rawHost = addr.slice(0, lastColon).replace(/^\[|\]$/gu, '')
    const port = Number(addr.slice(lastColon + 1))
    if (!Number.isInteger(port) || port < 1 || port > 65535 || excludePorts.has(port)) continue
    if (byPort.has(port)) continue
    const host = rawHost === '*' || rawHost === '0.0.0.0' || rawHost === '::' || rawHost === '::1' ? '127.0.0.1' : rawHost
    const { label, likelyHttp } = classifyListeningPort(port, processName)
    byPort.set(port, {
      port,
      host,
      url: `http://${host}:${port}/`,
      pid: Number.isFinite(pid) ? pid : null,
      processName,
      label,
      likelyHttp,
    })
  }
  return Array.from(byPort.values()).sort((a, b) => Number(b.likelyHttp) - Number(a.likelyHttp) || a.port - b.port)
}

/** Parse Linux `ss -tlnp` output. */
export function parseSsListeners(output: string, excludePorts: ReadonlySet<number> = new Set()): DiscoveredDevPort[] {
  const byPort = new Map<number, DiscoveredDevPort>()
  for (const line of output.split(/\r?\n/u)) {
    if (!line || line.startsWith('State') || !line.includes('LISTEN')) continue
    const parts = line.trim().split(/\s+/u)
    const localAddr = parts[3]
    if (!localAddr) continue
    const lastColon = localAddr.lastIndexOf(':')
    if (lastColon < 0) continue
    const rawHost = localAddr.slice(0, lastColon).replace(/^\[|\]$/gu, '')
    const port = Number(localAddr.slice(lastColon + 1))
    if (!Number.isInteger(port) || port < 1 || port > 65535 || excludePorts.has(port)) continue
    if (byPort.has(port)) continue
    const procMatch = /users:\(\("([^"]+)",pid=(\d+)/u.exec(line)
    const processName = procMatch ? procMatch[1]! : ''
    const pid = procMatch ? Number(procMatch[2]) : null
    const host = rawHost === '*' || rawHost === '0.0.0.0' || rawHost === '::' || rawHost === '::1' ? '127.0.0.1' : rawHost
    const { label, likelyHttp } = classifyListeningPort(port, processName)
    byPort.set(port, {
      port,
      host,
      url: `http://${host}:${port}/`,
      pid: pid !== null && Number.isFinite(pid) ? pid : null,
      processName,
      label,
      likelyHttp,
    })
  }
  return Array.from(byPort.values()).sort((a, b) => Number(b.likelyHttp) - Number(a.likelyHttp) || a.port - b.port)
}

export function discoverLocalDevPorts(options: { excludePorts?: number[], httpOnly?: boolean } = {}): DiscoveredDevPort[] {
  const exclude = new Set(options.excludePorts ?? [])
  let ports: DiscoveredDevPort[] = []
  try {
    if (process.platform === 'darwin') {
      const res = spawnSync('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 2000 })
      if (res.status === 0 && res.stdout) ports = parseLsofListeners(res.stdout, exclude)
    }
    else if (process.platform === 'linux') {
      const res = spawnSync('ss', ['-tlnp'], { encoding: 'utf8', timeout: 2000 })
      if (res.status === 0 && res.stdout) ports = parseSsListeners(res.stdout, exclude)
    }
  }
  catch {
    ports = []
  }
  return options.httpOnly ? ports.filter(p => p.likelyHttp) : ports
}
