import type { BuddyProjectEntry, FixAction, ItemKind, ItemState } from '../../src/runs'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'
import { desktopResource } from '@stacksjs/desktop-build'
import { listProjects } from '@stacksjs/path'
import { redact } from '../../src/ai/redact'
import { actions, addCheckout, createRuns, createWorkspace, loadBuddyProjects, RunError, unregisterBuddyProject } from '../../src/runs'
import { chooseFolder } from './folder-picker'

const workspace = createWorkspace(listProjects)
const runs = createRuns({
  dataDir: process.env.STACKS_DESKTOP_DATA_DIR || join(homedir(), '.buddy', 'desktop'),
  cli() {
    const executable = desktopResource('buddy-cli')
    return executable ? [executable] : undefined
  },
  checkouts: () => workspace.ensureCheckouts(),
  token: () => workspace.token(),
})

function respond(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
}

/** What a request asks for, or nothing when it is not a JSON object. */
async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null) as unknown
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}
}

async function startRun(request: Request) {
  const body = await bodyOf(request)
  if (typeof body.action !== 'string' || !Object.hasOwn(actions, body.action)) return respond({ message: 'Select a Buddy action.' }, 400)
  const { project } = body
  const checkout = typeof project === 'string'
    ? workspace.checkout(project) ?? (await workspace.ensureCheckouts()).find(item => item.id === project)
    : undefined
  if (!checkout || (body.repository && checkout.repository !== body.repository)) return respond({ message: 'Select a matching local checkout.' }, 400)
  return respond(runs.start(body, checkout), 202)
}

interface Picker {
  status: 'idle' | 'open' | 'added' | 'failed'
  project?: BuddyProjectEntry
  message?: string
}

let picker: Picker = { status: 'idle' }

/**
 * Let somebody choose a folder to add. The window asks how it went, since a
 * request does not stay open for as long as a person may take.
 */
function pickFolder() {
  if (picker.status === 'open') return respond(picker, 202)
  picker = { status: 'open' }
  void (async () => {
    try {
      const folder = await chooseFolder()
      const project = folder ? await addCheckout(folder) : undefined
      if (project) workspace.invalidate()
      picker = project ? { status: 'added', project } : { status: 'idle' }
    }
    catch (failure) { picker = { status: 'failed', message: redact(failure instanceof Error ? failure.message : String(failure)) } }
  })()
  return respond(picker, 202)
}

export default async function handleNativeRequest(request: Request): Promise<Response> {
  const url = new URL(request.url)
  try {
    if (request.method === 'GET' && url.pathname === '/api/workspace') {
      const status = url.searchParams.get('state')
      const state: ItemState = status === 'closed' || status === 'all' ? status : 'open'
      return respond(await workspace.feed(state, url.searchParams.get('refresh') === '1'))
    }
    if (request.method === 'GET' && url.pathname === '/api/item') {
      const repository = url.searchParams.get('repo') ?? ''
      const number = Number(url.searchParams.get('number'))
      const kind = url.searchParams.get('kind')
      if (!Number.isSafeInteger(number) || number < 1 || (kind !== 'issue' && kind !== 'pull')) return respond({ message: 'Invalid issue or pull request.' }, 400)
      const detail = await workspace.detail(repository, number, kind as ItemKind)
      return detail ? respond(detail) : respond({ message: 'This repository has no registered local checkout.' }, 404)
    }
    if (url.pathname === '/api/projects') {
      if (request.method === 'GET') return respond(loadBuddyProjects())
      if (request.method === 'POST') {
        const body = await request.json().catch(() => null) as { path?: unknown } | null
        const target = typeof body?.path === 'string' ? body.path.trim() : ''
        let isDir = false
        if (target && isAbsolute(target)) {
          try { isDir = statSync(target).isDirectory() }
          catch { isDir = false }
        }
        if (!isDir)
          return respond({ message: 'Select an existing absolute local repository directory.' }, 400)
        const registered = await addCheckout(target)
        workspace.invalidate()
        return respond(registered, 201)
      }
      if (request.method === 'DELETE') {
        const id = url.searchParams.get('id') ?? ''
        if (!id) return respond({ message: 'Missing project id.' }, 400)
        const removed = unregisterBuddyProject(id)
        if (removed)
          workspace.invalidate()
        return respond({ removed })
      }
      return respond({ message: 'Method unavailable.' }, 405)
    }
    if (url.pathname === '/api/projects/choose') {
      if (request.method === 'GET') return respond(picker)
      if (request.method === 'POST') return pickFolder()
      return respond({ message: 'Method unavailable.' }, 405)
    }
    if (url.pathname === '/api/runs') {
      if (request.method === 'GET') return respond(runs.list())
      if (request.method === 'POST') return await startRun(request)
      return respond({ message: 'Method unavailable.' }, 405)
    }
    if (request.method === 'POST') {
      if (url.pathname === '/api/runs/cancel') {
        runs.cancel((await bodyOf(request)).runId)
        return respond({ stopping: true }, 202)
      }
      const fixAction = url.pathname.match(/^\/api\/runs\/(apply|test|commit|remove)-fix$/)?.[1] as FixAction | undefined
      if (fixAction) return respond(await runs.fix(fixAction, await bodyOf(request)), fixAction === 'test' ? 202 : 200)
    }
    return respond({ message: 'Not found.' }, 404)
  }
  catch (failure) {
    if (failure instanceof RunError) return respond({ message: failure.message }, failure.status)
    return respond({ message: redact(failure instanceof Error ? failure.message : String(failure)) }, 502)
  }
}
