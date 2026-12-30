import type { CLI } from '@stacksjs/types'
import { resolve } from 'node:path'
import process from 'node:process'
import { nativeBuddyId, readLocalToken } from '@harness/server'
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

function parsePipeWorkdayItems(raw: string | string[] | undefined): Array<{
  app: string
  status: string
  summary: string
  detail?: string
}> {
  const entries = Array.isArray(raw) ? raw : (raw ? [raw] : [])
  const out: Array<{ app: string, status: string, summary: string, detail?: string }> = []
  for (const entry of entries) {
    const parts = entry.split('|').map(part => part.trim())
    if (parts.length < 3 || !parts[0] || !parts[2]) continue
    out.push({
      app: parts[0],
      status: parts[1] || 'shipped',
      summary: parts[2],
      ...(parts[3] ? { detail: parts[3] } : {}),
    })
  }
  return out
}

/**
 * Buddies Board & Overseer CLI commands:
 * - `buddies:report`: post live status from external Antigravity, Claude Code, or Codex sessions
 * - `buddies:leave`: remove an external buddy card while preserving today's commit count
 * - `buddies:board`: print the current Buddies Board summary or raw JSON
 * - `buddies:suggest`: attach, dispatch, or clear an Overseer next-prompt suggestion
 * - `buddies:note`: list, publish, remove, or clear Overseer notes
 * - `buddies:workday`: inspect, publish, append, or clear today's Workday Progress rollup
 * - `buddies:rules`: list, add, edit, or delete standing Orchestrator rules
 * - `buddies:sync-commits`: trigger live GitHub commits-today sync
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
            totals: { urgent: number, active: number, cli: number, done: number, commitsToday: number, commitsSource?: string, suggestionsReady: number }
            buddies: Array<{ id: string, lane: string, source: string, app: string, title: string, model: string, modeDetail: string }>
          }
          const t = board.totals
          const src = t.commitsSource === 'github' ? ' (GitHub)' : ''
          console.log(`Buddies Board: ${t.urgent} Urgent | ${t.active} Active | ${t.cli} CLI Mode | ${t.done} Done | ${t.commitsToday} commits today${src} | ${t.suggestionsReady} suggestions`)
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

  cli
    .command('buddies:suggest', 'Attach, dispatch, or clear an Overseer next-prompt suggestion for a buddy')
    .option('--url [url]', 'Buddy server base URL (or set BUDDY_URL)')
    .option('--buddy [id]', 'Target buddy ID (e.g. native-12 or ext-...)')
    .option('--session [id]', 'Target native Buddy thread session ID')
    .option('--app [name]', 'Target buddy by app or repository name')
    .option('--summary [text]', 'Short 1-line summary shown on the Done card')
    .option('--prompt [text]', 'Full next prompt to attach or dispatch')
    .option('--author [label]', 'Overseer author label', { default: 'Overseer' })
    .option('--run', 'Immediately dispatch the prompt into a native Buddy thread', { default: false })
    .option('--clear', 'Clear the attached suggestion from the target buddy', { default: false })
    .option('--json', 'Output raw JSON response', { default: false })
    .action(async (options: {
      url?: string
      buddy?: string
      session?: string
      app?: string
      summary?: string
      prompt?: string
      author?: string
      run: boolean
      clear: boolean
      json: boolean
    }) => {
      const baseUrl = resolveServerBaseUrl(options.url)
      const sessionNum = options.session ? Number(options.session) : undefined
      const resolvedBuddyId = options.buddy?.trim() || (sessionNum && Number.isSafeInteger(sessionNum) ? nativeBuddyId(sessionNum) : '')

      try {
        if (options.clear) {
          if (!resolvedBuddyId) {
            console.error('Provide --buddy <id> or --session <id> to clear a suggestion.')
            process.exit(ExitCode.FatalError)
          }
          const result = await buddiesRequest(baseUrl, `/api/buddies/suggestions/${encodeURIComponent(resolvedBuddyId)}`, { method: 'DELETE' })
          if (options.json) console.log(JSON.stringify(result.data, null, 2))
          else console.log(result.ok ? `Cleared suggestion for ${resolvedBuddyId}.` : `Failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`)
          process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
        }

        if (options.run && !options.summary) {
          if (!resolvedBuddyId) {
            console.error('Provide --buddy <native-id> or --session <id> to run a suggestion.')
            process.exit(ExitCode.FatalError)
          }
          const result = await buddiesRequest(baseUrl, `/api/buddies/suggestions/${encodeURIComponent(resolvedBuddyId)}/run`, {
            method: 'POST',
            body: options.prompt ? { prompt: options.prompt } : {},
          })
          if (options.json) console.log(JSON.stringify(result.data, null, 2))
          else console.log(result.ok ? `Dispatched suggestion to ${resolvedBuddyId}.` : `Failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`)
          process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
        }

        if (!options.summary?.trim() || !options.prompt?.trim()) {
          console.error('Both --summary and --prompt are required when attaching a suggestion.')
          process.exit(ExitCode.FatalError)
        }

        const attachResult = await buddiesRequest(baseUrl, '/api/buddies/suggestions', {
          method: 'POST',
          body: {
            ...(resolvedBuddyId ? { buddyId: resolvedBuddyId } : {}),
            ...(sessionNum && Number.isSafeInteger(sessionNum) ? { sessionId: sessionNum } : {}),
            ...(options.app ? { app: options.app } : {}),
            summary: options.summary,
            prompt: options.prompt,
            author: options.author || 'Overseer',
          },
        })
        if (!attachResult.ok) {
          if (options.json) console.log(JSON.stringify(attachResult.data, null, 2))
          else console.error(`Failed to attach suggestion (HTTP ${attachResult.status}):`, attachResult.data)
          process.exit(ExitCode.FatalError)
        }

        if (options.run) {
          const attached = attachResult.data as { buddy?: { id?: string } }
          const targetId = attached?.buddy?.id || resolvedBuddyId
          const runResult = await buddiesRequest(baseUrl, `/api/buddies/suggestions/${encodeURIComponent(targetId)}/run`, {
            method: 'POST',
            body: {},
          })
          if (options.json) console.log(JSON.stringify(runResult.data, null, 2))
          else console.log(runResult.ok ? `Attached and dispatched suggestion to ${targetId}.` : `Attached, but dispatch failed (HTTP ${runResult.status}).`)
          process.exit(runResult.ok ? ExitCode.Success : ExitCode.FatalError)
        }

        if (options.json) {
          console.log(JSON.stringify(attachResult.data, null, 2))
        }
        else {
          const attached = attachResult.data as { buddy?: { id?: string, app?: string } }
          console.log(`Queued suggestion on ${attached?.buddy?.id ?? 'buddy'} (${attached?.buddy?.app ?? 'workspace'}): ${options.summary}`)
        }
        process.exit(ExitCode.Success)
      }
      catch (error) {
        console.error(`Could not reach Buddy server at ${baseUrl}:`, error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.FatalError)
      }
    })

  cli
    .command('buddies:note', 'List, add, remove, or clear Overseer notes on the Buddies Board')
    .option('--url [url]', 'Buddy server base URL (or set BUDDY_URL)')
    .option('--level [level]', 'Note level: info, warn, urgent, or done', { default: 'info' })
    .option('--title [title]', 'Note title')
    .option('--body [body]', 'Note body text')
    .option('--author [label]', 'Overseer author label', { default: 'Overseer' })
    .option('--buddy [id]', 'Linked buddy ID for urgent auto-clear')
    .option('--app [name]', 'Linked app or repo name for urgent auto-clear')
    .option('--replace', 'Replace existing notes when adding', { default: false })
    .option('--remove [id]', 'Remove a specific note by ID')
    .option('--clear', 'Clear all notes (or filter with --level urgent)', { default: false })
    .option('--json', 'Output raw JSON response', { default: false })
    .action(async (options: {
      url?: string
      level?: string
      title?: string
      body?: string
      author?: string
      buddy?: string
      app?: string
      replace: boolean
      remove?: string
      clear: boolean
      json: boolean
    }) => {
      const baseUrl = resolveServerBaseUrl(options.url)
      try {
        if (options.remove?.trim()) {
          const result = await buddiesRequest(baseUrl, `/api/buddies/notes/${encodeURIComponent(options.remove.trim())}`, { method: 'DELETE' })
          if (options.json) console.log(JSON.stringify(result.data, null, 2))
          else console.log(result.ok ? `Removed note ${options.remove}.` : `Failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`)
          process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
        }

        if (options.clear) {
          const levelQuery = options.level && ['info', 'warn', 'urgent', 'done'].includes(options.level) ? `?level=${options.level}` : ''
          const result = await buddiesRequest(baseUrl, `/api/buddies/notes${levelQuery}`, { method: 'DELETE' })
          if (options.json) console.log(JSON.stringify(result.data, null, 2))
          else console.log(result.ok ? 'Cleared Overseer notes.' : `Failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`)
          process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
        }

        if (options.title?.trim() || options.body?.trim()) {
          if (!options.title?.trim() || !options.body?.trim()) {
            console.error('Both --title and --body are required to add a note.')
            process.exit(ExitCode.FatalError)
          }
          const result = await buddiesRequest(baseUrl, '/api/buddies/notes', {
            method: 'POST',
            body: {
              level: options.level || 'info',
              title: options.title,
              body: options.body,
              author: options.author || 'Overseer',
              replace: options.replace,
              ...(options.buddy ? { buddyId: options.buddy } : {}),
              ...(options.app ? { app: options.app } : {}),
            },
          })
          if (options.json) console.log(JSON.stringify(result.data, null, 2))
          else console.log(result.ok ? `Saved Overseer note: ${options.title}` : `Failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`)
          process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
        }

        const result = await buddiesRequest(baseUrl, '/api/buddies/notes')
        if (!result.ok) {
          console.error(`Failed to list notes (HTTP ${result.status})`)
          process.exit(ExitCode.FatalError)
        }
        if (options.json) {
          console.log(JSON.stringify(result.data, null, 2))
        }
        else {
          const data = result.data as { notes?: Array<{ id: string, level: string, title: string, body: string }> }
          const notes = data?.notes ?? []
          if (notes.length === 0) console.log('No Overseer notes.')
          for (const note of notes) console.log(`  [${note.level.toUpperCase()}] ${note.id} - ${note.title}: ${note.body}`)
        }
        process.exit(ExitCode.Success)
      }
      catch (error) {
        console.error(`Could not reach Buddy server at ${baseUrl}:`, error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.FatalError)
      }
    })

  cli
    .command('buddies:workday', 'View, publish, append, or clear today Workday Progress rollup')
    .option('--url [url]', 'Buddy server base URL (or set BUDDY_URL)')
    .option('--headline [text]', 'Combined workday headline')
    .option('--overview [text]', 'Short workday overview')
    .option('--item [entry]', 'Workday item formatted as "app|status|summary|detail"')
    .option('--items-json [json]', 'JSON array of workday items')
    .option('--author [label]', 'Overseer author label', { default: 'Overseer' })
    .option('--append', 'Append items to today rollup instead of replacing', { default: false })
    .option('--clear', 'Clear today workday progress rollup', { default: false })
    .option('--json', 'Output raw JSON response', { default: false })
    .action(async (options: {
      url?: string
      headline?: string
      overview?: string
      item?: string | string[]
      itemsJson?: string
      author?: string
      append: boolean
      clear: boolean
      json: boolean
    }) => {
      const baseUrl = resolveServerBaseUrl(options.url)
      try {
        if (options.clear) {
          const result = await buddiesRequest(baseUrl, '/api/buddies/workday', { method: 'DELETE' })
          if (options.json) console.log(JSON.stringify(result.data, null, 2))
          else console.log(result.ok ? 'Cleared workday progress.' : `Failed (HTTP ${result.status})`)
          process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
        }

        const parsedItems = options.itemsJson
          ? JSON.parse(options.itemsJson)
          : parsePipeWorkdayItems(options.item)

        if (Array.isArray(parsedItems) && parsedItems.length > 0) {
          const result = await buddiesRequest(baseUrl, '/api/buddies/workday', {
            method: 'POST',
            body: {
              ...(options.headline ? { headline: options.headline } : {}),
              ...(options.overview ? { overview: options.overview } : {}),
              items: parsedItems,
              author: options.author || 'Overseer',
              append: options.append,
            },
          })
          if (options.json) console.log(JSON.stringify(result.data, null, 2))
          else console.log(result.ok ? `Saved workday progress (${parsedItems.length} item${parsedItems.length === 1 ? '' : 's'}).` : `Failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`)
          process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
        }

        const result = await buddiesRequest(baseUrl, '/api/buddies/workday')
        if (!result.ok) {
          console.error(`Failed to read workday progress (HTTP ${result.status})`)
          process.exit(ExitCode.FatalError)
        }
        if (options.json) {
          console.log(JSON.stringify(result.data, null, 2))
        }
        else {
          const data = result.data as { workday?: { headline: string, date: string, items: Array<{ app: string, status: string, summary: string, detail?: string }> } | null }
          if (!data?.workday) {
            console.log('No workday progress published yet today.')
          }
          else {
            console.log(`${data.workday.headline} (${data.workday.date})`)
            for (let i = 0; i < data.workday.items.length; i += 1) {
              const item = data.workday.items[i]!
              console.log(`  ${i + 1}. [${item.status}] ${item.app}: ${item.summary}${item.detail ? ` (${item.detail})` : ''}`)
            }
          }
        }
        process.exit(ExitCode.Success)
      }
      catch (error) {
        console.error(`Failed workday command:`, error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.FatalError)
      }
    })

  cli
    .command('buddies:rules', 'List, add, update, or remove standing Orchestrator rules')
    .option('--url [url]', 'Buddy server base URL (or set BUDDY_URL)')
    .option('--add [text]', 'Add a new standing rule')
    .option('--edit [id]', 'Update an existing rule by ID')
    .option('--text [text]', 'Updated rule text when using --edit')
    .option('--category [category]', 'Rule category: git, commits, stack, workflow, or general', { default: 'workflow' })
    .option('--remove [id]', 'Delete a rule by ID')
    .option('--json', 'Output raw JSON response', { default: false })
    .action(async (options: {
      url?: string
      add?: string
      edit?: string
      text?: string
      category?: string
      remove?: string
      json: boolean
    }) => {
      const baseUrl = resolveServerBaseUrl(options.url)
      try {
        if (options.remove?.trim()) {
          const result = await buddiesRequest(baseUrl, `/api/buddies/rules/${encodeURIComponent(options.remove.trim())}`, { method: 'DELETE' })
          if (options.json) console.log(JSON.stringify(result.data, null, 2))
          else console.log(result.ok ? `Removed rule ${options.remove}.` : `Failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`)
          process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
        }

        if (options.edit?.trim()) {
          const result = await buddiesRequest(baseUrl, `/api/buddies/rules/${encodeURIComponent(options.edit.trim())}`, {
            method: 'PATCH',
            body: {
              ...(options.text ? { text: options.text } : {}),
              ...(options.category ? { category: options.category } : {}),
            },
          })
          if (options.json) console.log(JSON.stringify(result.data, null, 2))
          else console.log(result.ok ? `Updated rule ${options.edit}.` : `Failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`)
          process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
        }

        if (options.add?.trim()) {
          const result = await buddiesRequest(baseUrl, '/api/buddies/rules', {
            method: 'POST',
            body: { text: options.add, category: options.category || 'general' },
          })
          if (options.json) console.log(JSON.stringify(result.data, null, 2))
          else console.log(result.ok ? `Added standing rule (${options.category || 'general'}).` : `Failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`)
          process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
        }

        const result = await buddiesRequest(baseUrl, '/api/buddies/rules')
        if (!result.ok) {
          console.error(`Failed to list standing rules (HTTP ${result.status})`)
          process.exit(ExitCode.FatalError)
        }
        if (options.json) {
          console.log(JSON.stringify(result.data, null, 2))
        }
        else {
          const data = result.data as { rules?: Array<{ id: string, category: string, text: string }> }
          for (const rule of data?.rules ?? []) {
            console.log(`  [${rule.category.toUpperCase().padEnd(8)}] ${rule.id}: ${rule.text}`)
          }
        }
        process.exit(ExitCode.Success)
      }
      catch (error) {
        console.error(`Could not reach Buddy server at ${baseUrl}:`, error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.FatalError)
      }
    })

  cli
    .command('buddies:sync-commits', 'Sync live GitHub commits-today totals into the Buddies Board')
    .option('--url [url]', 'Buddy server base URL (or set BUDDY_URL)')
    .option('--json', 'Output raw JSON response', { default: false })
    .action(async (options: { url?: string, json: boolean }) => {
      const baseUrl = resolveServerBaseUrl(options.url)
      try {
        const result = await buddiesRequest(baseUrl, '/api/buddies/commits/sync', { method: 'POST', body: {} })
        if (options.json) {
          console.log(JSON.stringify(result.data, null, 2))
        }
        else if (result.ok) {
          const data = result.data as { synced?: boolean, totals?: { commitsToday: number, commitsSource: string, githubLogin?: string } }
          console.log(data?.synced
            ? `Synced GitHub commits for @${data.totals?.githubLogin ?? 'user'}: ${data.totals?.commitsToday ?? 0} commits today.`
            : `GitHub sync unavailable; using local ledger (${data?.totals?.commitsToday ?? 0} commits today).`)
        }
        else {
          console.error(`Failed to sync commits (HTTP ${result.status}):`, result.data)
        }
        process.exit(result.ok ? ExitCode.Success : ExitCode.FatalError)
      }
      catch (error) {
        console.error(`Could not reach Buddy server at ${baseUrl}:`, error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.FatalError)
      }
    })
}
