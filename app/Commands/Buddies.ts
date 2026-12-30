import type { CLI } from '@stacksjs/types'
import { resolve } from 'node:path'
import process from 'node:process'
import { readLocalToken } from '@harness/server'
import { ExitCode } from '@stacksjs/types'

const DEFAULT_BUDDY_URL = 'http://127.0.0.1:4190'

function resolveServerBaseUrl(explicit?: string): string {
  const raw = explicit?.trim() || process.env.BUDDY_URL?.trim() || process.env.HARNESS_URL?.trim() || DEFAULT_BUDDY_URL
  return raw.replace(/\/+$/u, '')
}

async function buddiesRequest(
  baseUrl: string,
  path: string,
  options: { method?: string, body?: unknown } = {},
): Promise<{ ok: boolean, status: number, data: unknown }> {
  const token = await readLocalToken().catch(() => null)
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  if (options.body !== undefined) headers['content-type'] = 'application/json'

  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  })
  const data = await response.json().catch(() => null)
  return { ok: response.ok, status: response.status, data }
}

/**
 * External buddy CLI adapter for reporting status onto Buddy's Buddies Board:
 * - `buddies:report`: post live status from Antigravity, Claude Code, Codex, or scripts
 * - `buddies:leave`: remove an external buddy card while preserving today's commit count
 * - `buddies:board`: print the current Buddies Board summary or raw JSON
 */
export default function (cli: CLI) {
  cli
    .command('buddies:report', 'Report an external buddy status card to the local Buddy server')
    .option('--url [url]', 'Buddy server base URL (or set BUDDY_URL)')
    .option('--id [id]', 'Stable external buddy ID')
    .option('--mode [mode]', 'Activity mode: coding, cli, question, or done', { default: 'coding' })
    .option('--lane [lane]', 'Optional lane hint: active, semibg, bg, urgent, or done')
    .option('--detail [text]', 'Short activity detail next to the mode badge')
    .option('--app [name]', 'Repository or app name')
    .option('--title [title]', 'Card title (defaults to app name)')
    .option('--dir [path]', 'Workspace directory path', { default: '.' })
    .option('--branch [name]', 'Current git branch')
    .option('--model [label]', 'Buddy model label (e.g. "Antigravity Neon", "Claude Opus", "Codex")')
    .option('--origin [origin]', 'Task origin: chris or self', { default: 'chris' })
    .option('--origin-label [label]', 'Custom origin badge label')
    .option('--done [text]', 'What has been completed so far')
    .option('--next [text]', 'Exact next step in progress')
    .option('--blocking [text]', 'Question or blocker (omit or pass "none" when clear)')
    .option('--json', 'Output raw JSON response', { default: false })
    .action(async (options: {
      url?: string
      id?: string
      mode?: string
      lane?: string
      detail?: string
      app?: string
      title?: string
      dir?: string
      branch?: string
      model?: string
      origin?: string
      originLabel?: string
      done?: string
      next?: string
      blocking?: string
      json: boolean
    }) => {
      const baseUrl = resolveServerBaseUrl(options.url)
      const payload = {
        ...(options.id ? { id: options.id } : {}),
        ...(options.lane ? { lane: options.lane } : {}),
        mode: options.mode || 'coding',
        ...(options.detail ? { detail: options.detail } : {}),
        ...(options.app ? { app: options.app } : {}),
        ...(options.title ? { title: options.title } : {}),
        dir: resolve(options.dir || '.'),
        ...(options.branch ? { branch: options.branch } : {}),
        ...(options.model ? { model: options.model } : {}),
        origin: options.origin || 'chris',
        ...(options.originLabel ? { originLabel: options.originLabel } : {}),
        ...(options.done ? { done: options.done } : {}),
        ...(options.next ? { next: options.next } : {}),
        ...(options.blocking !== undefined ? { blocking: options.blocking } : {}),
      }

      try {
        const result = await buddiesRequest(baseUrl, '/api/buddies/report', { method: 'POST', body: payload })
        if (options.json) {
          console.log(JSON.stringify(result.data, null, 2))
        }
        else if (result.ok) {
          const data = result.data as { buddy?: { id?: string, lane?: string, app?: string } }
          console.log(`Reported ${data?.buddy?.id ?? 'buddy'} (${data?.buddy?.app ?? 'workspace'}) -> ${data?.buddy?.lane ?? 'active'}`)
        }
        else {
          console.error(`Failed to report buddy (HTTP ${result.status}):`, result.data)
        }
        process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
      }
      catch (error) {
        console.error(`Could not reach Buddy server at ${baseUrl}:`, error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.FatalError)
      }
    })

  cli
    .command('buddies:leave', 'Remove an external buddy from the Buddies Board while preserving today commits')
    .option('--url [url]', 'Buddy server base URL (or set BUDDY_URL)')
    .option('--id [id]', 'External buddy ID to remove')
    .option('--app [name]', 'Repository or app name')
    .option('--dir [path]', 'Workspace directory path')
    .option('--model [label]', 'Buddy model label')
    .option('--json', 'Output raw JSON response', { default: false })
    .action(async (options: { url?: string, id?: string, app?: string, dir?: string, model?: string, json: boolean }) => {
      const baseUrl = resolveServerBaseUrl(options.url)
      const payload = {
        ...(options.id ? { id: options.id } : {}),
        ...(options.app ? { app: options.app } : {}),
        ...(options.dir ? { dir: resolve(options.dir) } : {}),
        ...(options.model ? { model: options.model } : {}),
      }
      try {
        const result = await buddiesRequest(baseUrl, '/api/buddies/leave', { method: 'POST', body: payload })
        if (options.json) {
          console.log(JSON.stringify(result.data, null, 2))
        }
        else if (result.ok) {
          const data = result.data as { removed?: { id?: string } | null }
          console.log(data?.removed ? `Removed ${data.removed.id} from Buddies Board.` : 'No matching external buddy found.')
        }
        else {
          console.error(`Failed to leave Buddies Board (HTTP ${result.status}):`, result.data)
        }
        process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
      }
      catch (error) {
        console.error(`Could not reach Buddy server at ${baseUrl}:`, error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.FatalError)
      }
    })

  cli
    .command('buddies:board', 'Inspect the current Buddies Board snapshot')
    .option('--url [url]', 'Buddy server base URL (or set BUDDY_URL)')
    .option('--profile [id]', 'Optional profile ID filter')
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action(async (options: { url?: string, profile?: string, json: boolean }) => {
      const baseUrl = resolveServerBaseUrl(options.url)
      const query = options.profile ? `?profile=${encodeURIComponent(options.profile)}` : ''
      try {
        const result = await buddiesRequest(baseUrl, `/api/buddies/board${query}`)
        if (!result.ok || !result.data) {
          console.error(`Failed to load Buddies Board (HTTP ${result.status})`)
          process.exit(ExitCode.FatalError)
        }
        if (options.json) {
          console.log(JSON.stringify(result.data, null, 2))
        }
        else {
          const board = result.data as {
            totals: { urgent: number, active: number, cli: number, done: number, commitsToday: number, suggestionsReady: number }
            buddies: Array<{ id: string, lane: string, source: string, app: string, title: string, model: string, modeDetail: string }>
          }
          const t = board.totals
          console.log(`Buddies Board: ${t.urgent} Urgent | ${t.active} Active | ${t.cli} CLI Mode | ${t.done} Done | ${t.commitsToday} commits today | ${t.suggestionsReady} suggestions`)
          for (const buddy of board.buddies) {
            console.log(`  [${buddy.lane.toUpperCase().padEnd(6)}] (${buddy.source.padEnd(8)}) ${buddy.app} - ${buddy.title} [${buddy.model}] - ${buddy.modeDetail}`)
          }
        }
        process.exit(ExitCode.Success)
      }
      catch (error) {
        console.error(`Could not reach Buddy server at ${baseUrl}:`, error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.FatalError)
      }
    })
}
