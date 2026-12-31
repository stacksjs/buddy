import type { WorkflowRunner } from './runner'
import { readRepositoryBody } from '../repository-commit'
import { workflowRunId } from './signals'

export const workflowRoutes = new Set(['/workflows', '/workflows/hooks', '/workflows/run', '/workflows/questions', '/workflows/source', '/workflows/definition', '/workflows/reload', '/workflows/signal', '/workflows/start', '/workflows/resume', '/workflows/cancel', '/workflows/schedule', '/workflows/tasks', '/workflows/task', '/workflows/view', '/workflows/action', '/workflows/thread'])

const headers = { 'cache-control': 'private, no-store', 'x-frame-options': 'DENY', 'vary': 'Accept' }

export async function respondWorkflows(runner: WorkflowRunner | null, profile: number | null, request: Request, url: URL, allowWebhooks = true) {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers })
  if (!runner) return json({ error: 'workflows-disabled' }, 404)
  if (profile === null) return json({ error: 'missing-profile' }, 404)
  const read = ['/workflows', '/workflows/run', '/workflows/hooks', '/workflows/questions', '/workflows/source', '/workflows/tasks'].includes(url.pathname)
  const method = read ? 'GET' : 'POST'
  if (request.method !== method)
    return new Response(null, { status: 405, headers: { ...headers, allow: method } })
  if (url.pathname === '/workflows/hooks') return allowWebhooks
    ? json({ hooks: runner.listWebhooks(profile) })
    : json({ error: 'blocked_by_policy' }, 403)
  if (url.pathname === '/workflows') return json(runner.list(profile, url.searchParams.get('skipped') === '1'))
  if (url.pathname === '/workflows/questions') return json({ questions: runner.questions(profile) })
  if (url.pathname === '/workflows/tasks') return json(runner.listScheduledTasks(profile))
  if (url.pathname === '/workflows/source') {
    const result = await runner.definitionSource(url.searchParams.get('workflow'))
    return json(result, 'error' in result ? result.error === 'invalid' ? 400 : result.error === 'missing' ? 404 : 409 : 200)
  }
  if (url.pathname === '/workflows/run') {
    const id = url.searchParams.get('id')
    const detail = id && workflowRunId.test(id) ? runner.show(profile, id) : null
    return detail ? json(detail) : json({ error: 'missing' }, 404)
  }
  if (url.pathname === '/workflows/reload')
    return json(await runner.reloadDefinitions(), 200)
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return json({ error: 'invalid-content-type' }, 415)
  const raw = await readRepositoryBody(request, 451_000)
  let input: Record<string, unknown> | null
  try {
    input = raw === null ? null : JSON.parse(raw)
    if (!input || typeof input !== 'object' || Array.isArray(input)) return json({ error: 'invalid' }, 400)
  }
  catch { return json({ error: 'invalid' }, 400) }
  if (url.pathname === '/workflows/start') {
    const result = runner.start(profile, input)
    return json(result, 'error' in result ? result.error === 'missing' ? 404 : 400 : result.replayed ? 200 : 202)
  }
  if (url.pathname === '/workflows/signal') {
    const result = runner.signal(profile, input)
    const status = 'error' in result ? result.error === 'missing' ? 404 : result.error === 'conflict' ? 409 : 400
      : result.status === 'buffered' ? 202 : 200
    return json(result, status)
  }
  // A save addresses a workflow by name, like the read it answers, so it comes
  // before the run-id check too.
  if (url.pathname === '/workflows/definition') {
    const result = await runner.saveDefinitionSource(input.workflow, input.source, input.baseline)
    return json(result, 'error' in result
      ? result.error === 'missing' ? 404 : result.error === 'stale' ? 409 : result.error === 'unwritable' ? 503 : 400
      : 200)
  }
  // A task is addressed by its own id, which is not a run id, so this is answered
  // before the run-id check the rest of these share.
  if (url.pathname === '/workflows/task') {
    // What to do with the task is said rather than inferred from which fields
    // arrived, so a save that forgets a field cannot read as a different request.
    const result = input.action === 'remove' ? runner.removeScheduledTask(profile, input.id)
      : input.action === 'enable' ? runner.setScheduledTaskEnabled(profile, input.id, input.enabled)
        : input.action === 'save' ? runner.saveScheduledTask(profile, input)
          : { error: 'invalid' as const }
    return json(result, 'error' in result ? result.error === 'missing' ? 404 : 400 : 200)
  }
  // Pausing addresses a schedule by workflow and schedule name, not a run id,
  // so it is answered before the run-id check the rest of these share.
  if (url.pathname === '/workflows/schedule') {
    const result = runner.setSchedulePaused(profile, input.workflow, input.schedule, input.paused)
    return json(result, 'error' in result ? result.error === 'missing' ? 404 : 400 : 200)
  }
  if (typeof input.id !== 'string' || !workflowRunId.test(input.id)) return json({ error: 'invalid' }, 400)
  const reason = url.pathname === '/workflows/cancel' ? input.reason : undefined
  if (reason !== undefined && typeof reason !== 'string') return json({ error: 'invalid' }, 400)
  const result = url.pathname === '/workflows/resume' ? runner.resume(profile, input.id) : runner.cancel(profile, input.id, reason)
  return json(result, 'error' in result ? result.error === 'missing' ? 404 : result.error === 'invalid' ? 400 : 409 : 200)
}
