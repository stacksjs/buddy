import type { Command } from '@harness/contract'
import type { HarnessState } from '@harness/engine'
import type { IssueTrackerAccounts } from './issue-tracker-accounts'
import { basename } from 'node:path'
import { acceptedIssueProjects } from '@harness/contract'
import { TrackerAccountError } from './issue-tracker-accounts'
import { readRepositoryBody } from './repository-commit'

/** Connect tracker accounts and choose the teams each project shows. */
export async function respondIssueTrackers(accounts: IssueTrackerAccounts, state: () => HarnessState,
  dispatch: (command: Command) => Promise<unknown>, request: Request, url: URL,
): Promise<Response> {
  const headers = { 'Cache-Control': 'private, no-store' }
  const fail = (error: string, status: number) => Response.json({ error }, { status, headers })
  const profile = Number(url.searchParams.get('profile'))
  const view = () => ({
    accounts: accounts.list().map(({ viewer: _viewer, email: _email, ...account }) => account),
    projects: [...state().workspaces.values()].filter(workspace => workspace.trusted && !workspace.scratch && workspace.profileId === profile)
      .map(workspace => ({ id: workspace.id, name: basename(workspace.path) || workspace.path, path: workspace.path, issueProjects: workspace.issueProjects ?? [] }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)),
  })
  if (request.method === 'GET') return Response.json(view(), { headers })
  if (request.method !== 'POST' && request.method !== 'PUT' && request.method !== 'DELETE') return new Response(null, { status: 405, headers })
  try {
    if (request.method === 'DELETE') {
      const id = url.searchParams.get('id') ?? ''
      if (!await accounts.disconnect(id)) return fail('This account is no longer connected.', 404)
      for (const workspace of state().workspaces.values()) {
        const projects = workspace.issueProjects?.filter(binding => binding.account !== id)
        if (projects && projects.length !== workspace.issueProjects!.length)
          await dispatch({ type: 'workspace.issue-projects', workspaceId: workspace.id, projects })
      }
      return Response.json(view(), { headers })
    }
    if (!request.headers.get('content-type')?.startsWith('application/json')) return new Response(null, { status: 415, headers })
    const raw = await readRepositoryBody(request, 16_384)
    const input = raw === null ? null : JSON.parse(raw) as Record<string, unknown> | null
    if (request.method === 'POST') {
      if ((input?.tracker !== 'linear' && input?.tracker !== 'jira') || typeof input.token !== 'string') return fail('Enter an API key.', 400)
      const text = (value: unknown) => typeof value === 'string' ? value : ''
      await accounts.connect(input.tracker, { token: input.token, site: text(input.site), email: text(input.email) }, AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]))
      return Response.json(view(), { status: 201, headers })
    }
    const projects = acceptedIssueProjects(input?.projects)
    const workspace = state().workspaces.get(Number(input?.workspace))
    if (!projects || !workspace?.trusted || workspace.scratch || workspace.profileId !== profile) return fail('Choose a project from this profile.', 400)
    const known = new Set(accounts.list().flatMap(account => account.projects.map(project => account.id + ' ' + project.key)))
    const before = new Set((workspace.issueProjects ?? []).map(binding => binding.account + ' ' + binding.project))
    if (projects.some(binding => !known.has(binding.account + ' ' + binding.project) && !before.has(binding.account + ' ' + binding.project)))
      return fail('That account cannot read this one. Connect it again to refresh what it can read.', 409)
    await dispatch({ type: 'workspace.issue-projects', workspaceId: workspace.id, projects })
    return Response.json(view(), { headers })
  }
  catch (cause) {
    // Other failures can hold part of a request.
    return cause instanceof TrackerAccountError ? fail(cause.message, 422) : fail('Could not save this change. Try again.', 500)
  }
}
