/**
 * Buddy's own tools for a project: reviews, CI repairs, merge gates, issue
 * triage, dependency updates, and audits.
 *
 * Each one is a command of the `buddy` CLI. `@buddysh/buddy` runs it, keeps
 * the history, and handles proposed fixes; this module decides which projects
 * it may run in and answers the pages that ask.
 */

import type { HarnessState } from '@harness/engine'
import type { ActionId, Checkout, FixAction, Run, Runs, Workspace } from '@buddysh/buddy/runs'
import { actions, command, createRuns, createWorkspace, redact, reviewReport, RunError, testResultLabel } from '@buddysh/buddy/runs'
import { listProjects } from '@stacksjs/path'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import process from 'node:process'
import { appRoot } from './app-root'
import { readRepositoryInput } from './repository-commit'
import { workspaceReturn } from './settings-location'

export interface ProjectToolsOptions {
  /** Where runs and the worktrees of applied fixes are kept */
  directory: string
  state: () => HarnessState
  /** Folders where the first Buddy kept its runs */
  earlier?: string[]
  /** Projects registered with the Stacks CLI */
  registered?: () => Array<{ id: string, name: string, path: string }>
  /** The command that starts Buddy's CLI */
  cli?: () => string[] | undefined
  /** The GitHub sign-in Buddy's commands use. Defaults to a token in the environment, then to `gh`. */
  token?: () => Promise<string | undefined>
}

async function githubSignIn(): Promise<string | undefined> {
  const { GITHUB_TOKEN, GH_TOKEN, BUDDY_TOKEN } = process.env
  const token = [GITHUB_TOKEN, GH_TOKEN, BUDDY_TOKEN].map(value => value?.trim()).find(Boolean)
  if (token) return token
  const result = await command(['gh', 'auth', 'token', '--hostname', 'github.com'], { timeout: 4_000 }).catch(() => null)
  return result?.code === 0 ? result.output.trim() || undefined : undefined
}

/** The places the first Buddy's Mac app kept its runs, newest first. */
export function firstBuddyFolders(home = homedir()): string[] {
  return [join(home, 'Library/Application Support/Buddy'), join(home, '.buddy/desktop')]
}

/** The CLI this app ships with, started by the Bun that runs the app. */
export function bundledBuddy(root = appRoot): string[] | undefined {
  // The installed app has one bundled script for it; a checkout runs the workspace package directly.
  const entry = [
    'packages/server/bundle/buddy.js',
    'packages/buddy/bin/entry.ts',
    'packages/buddy/dist/bin/entry.js',
    'node_modules/@buddysh/buddy/dist/bin/entry.js',
  ]
    .map(path => join(root, path)).find(path => existsSync(path))
  return entry ? [process.execPath, entry] : undefined
}

const GROUPS: Array<{ title: string, kind: 'project' | 'pull' | 'issue', actions: ActionId[] }> = [
  { title: 'Review', kind: 'pull', actions: ['preview-pr-fixes', 'review-pr', 'analyze-pr', 'post-review'] },
  { title: 'Failing checks', kind: 'pull', actions: ['diagnose-ci', 'repair-ci'] },
  { title: 'Merge gates', kind: 'pull', actions: ['check-gates', 'publish-gates'] },
  { title: 'Finishing touches', kind: 'pull', actions: ['preview-touch', 'run-touch', 'rebase-pr'] },
  { title: 'Triage', kind: 'issue', actions: ['preview-issue', 'triage-issue'] },
  { title: 'Local changes', kind: 'project', actions: ['review-local', 'fix-local'] },
  { title: 'Dependencies', kind: 'project', actions: ['scan', 'preview-update', 'update', 'dashboard', 'report', 'vuln-audit'] },
  { title: 'Repository care', kind: 'project', actions: ['audit', 'branches', 'cleanup', 'doctor'] },
]

/** The tools for a project, a pull request, or an issue, in the order they are shown. */
export function toolGroups(kind: 'project' | 'pull' | 'issue') {
  return GROUPS.filter(group => group.kind === kind).map(group => ({
    title: group.title,
    actions: group.actions.map(id => ({ id, title: actions[id].title, detail: actions[id].detail, writes: actions[id].writes })),
  }))
}

/** The page to go back to: the workspace, or the list the tools were opened from. */
function toolsReturn(value: string | null): string {
  const base = 'http://harness.local'
  if (value?.startsWith('/') && !value.startsWith('//') && URL.canParse(value, base)) {
    const url = new URL(value, base)
    if (url.origin === base && ['/pull-requests', '/issues', '/inbox'].includes(url.pathname)) return url.pathname + url.search
  }
  return workspaceReturn(value)
}

/** The tools page of a pull request or issue on GitHub, which is where Buddy's commands work. */
export function projectToolsHref(address: string | undefined, from: string): string {
  const [, repository, kind, number] = address?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/([1-9]\d*)$/i) ?? []
  return repository ? `/tools?${new URLSearchParams({ repository: repository.toLowerCase(), [kind === 'pull' ? 'pull' : 'issue']: String(number), from })}` : ''
}

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/

/** What the tools page shows for its address: a project's tools, or those of one pull request or issue. */
export function projectToolsView(params: URLSearchParams) {
  const repository = (params.get('repository') ?? '').toLowerCase()
  const kind = params.has('pull') ? 'pull' as const : params.has('issue') ? 'issue' as const : 'project' as const
  const number = kind === 'project' ? 0 : Number(params.get(kind))
  const named = REPOSITORY.test(repository)
  if (kind !== 'project' && (!named || !Number.isSafeInteger(number) || number < 1)) return null
  const from = toolsReturn(params.get('from'))
  return {
    kind, number, from, run: params.get('run') ?? '', project: params.get('project') ?? '',
    repository: named ? repository : '',
    heading: kind === 'project' ? 'Project tools' : `${kind === 'pull' ? 'Pull request' : 'Issue'} ${repository} #${number}`,
    projectHref: `/tools?${new URLSearchParams({ repository, from })}`,
    emptyText: named
      ? `There is no trusted checkout of ${repository} on this computer. Add the project first.`
      : 'There are no trusted projects with a GitHub repository yet. Add one in the workspace first.',
    groups: toolGroups(kind),
  }
}

const real = (path: string): string => {
  try { return realpathSync(path) }
  catch { return path }
}

export class ProjectTools {
  readonly workspace: Workspace
  private started: Runs | undefined
  /** Read again for each run, since somebody may sign in or out in between. */
  private token: string | undefined

  constructor(private readonly options: ProjectToolsOptions) {
    this.workspace = createWorkspace(() => this.known())
  }

  /** Reading the history waits for the first use, so a host that never opens a tool does nothing here. */
  get runs(): Runs {
    return this.started ??= createRuns({
      dataDir: this.options.directory,
      earlier: this.options.earlier,
      cli: this.options.cli ?? bundledBuddy,
      checkouts: () => this.checkouts(),
      token: () => this.token,
    })
  }

  private known() {
    const projects = [...this.options.state().workspaces.values()].filter(project => project.trusted && !project.scratch)
      .map(project => ({ id: `project-${project.id}`, name: basename(project.path), path: project.path }))
    let registered: ReturnType<typeof listProjects> | Array<{ id: string, name: string, path: string }> = []
    // A damaged registry must not hide the projects of this app.
    try { registered = (this.options.registered ?? listProjects)() }
    catch (error) { console.warn('[tools] could not read the Stacks projects:', error) }
    return [...projects, ...registered.map(({ id, name, path }) => ({ id, name, path }))]
  }

  /** Buddy's commands run a project's own configuration, so one that is not trusted here is left out, wherever else it is registered. */
  private allowed(checkout: Checkout): boolean {
    const matches = [...this.options.state().workspaces.values()].filter(project => !project.scratch && real(project.path) === real(checkout.path))
    return !matches.length || matches.some(project => project.trusted)
  }

  async checkouts(): Promise<Checkout[]> {
    return (await this.workspace.ensureCheckouts()).filter(checkout => this.allowed(checkout))
  }

  async start(request: Record<string, unknown>): Promise<Run> {
    const { project, repository } = request
    const find = (checkouts: Checkout[]) => checkouts.find(checkout => typeof project === 'string'
      ? checkout.id === project
      : typeof repository === 'string' && checkout.repository === repository.toLowerCase())
    let checkout = find(await this.checkouts())
    if (!checkout) {
      // Somebody may have added or trusted the project a moment ago.
      this.workspace.invalidate()
      checkout = find(await this.checkouts())
    }
    if (!checkout || (typeof repository === 'string' && checkout.repository !== repository.toLowerCase()))
      throw new RunError('Buddy has no trusted checkout of this repository on this computer.', 404)
    this.token = await (this.options.token ?? githubSignIn)()
    return this.runs.start(request, checkout)
  }

  close(): void {
    this.started?.close()
  }
}

/** One line of the list of runs. */
export function runRow(run: Run) {
  return {
    id: run.id, action: run.action, title: actions[run.action].title, project: run.project, repository: run.repository,
    number: run.number ?? null, startedAt: run.startedAt, status: run.status,
  }
}

/** Everything the page shows about one run. */
export function runDetail(run: Run) {
  const fixes = run.fixPreview?.fixes ?? []
  return {
    ...runRow(run),
    output: run.output,
    report: run.status === 'running' ? null : reviewReport(run.output),
    head: run.fixPreview?.headSha ?? '',
    fixes: fixes.map((fix, index) => {
      const lines = fix.original.split('\n').length
      const check = run.fixChecks?.[index]
      const commit = run.fixCommits?.[index]
      return {
        index, path: fix.path, place: `${fix.path}:${lines > 1 ? `${fix.line}-${fix.line + lines - 1}` : fix.line}`,
        original: fix.original, replacement: fix.replacement, worktree: run.appliedFixes?.[index] ?? '',
        check: check ? { status: check.status, files: check.files, output: check.output } : null,
        checkLabel: testResultLabel(check?.status ?? '', check?.output ?? ''),
        commit: commit ? { sha: commit.sha, branch: commit.branch ?? '', message: commit.message ?? '' } : null,
      }
    }),
  }
}

const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' }

export const projectToolRoutes = new Set(['/api/tools/projects', '/api/tools/runs', '/api/tools/runs/cancel', '/api/tools/fixes'])

export async function respondProjectTools(tools: ProjectTools, request: Request, url: URL): Promise<Response> {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers })
  const only = (allow: string) => new Response(null, { status: 405, headers: { ...headers, allow } })
  try {
    if (url.pathname === '/api/tools/projects') {
      if (request.method !== 'GET') return only('GET')
      if (url.searchParams.get('refresh') === '1') tools.workspace.invalidate()
      return json({ projects: await tools.checkouts() })
    }
    if (url.pathname === '/api/tools/runs' && request.method === 'GET') {
      const { runs, problem } = tools.runs.list()
      const id = url.searchParams.get('run')
      const picked = id ? runs.find(run => run.id === id) : runs[0]
      return json({ runs: runs.map(runRow), problem: problem ?? '', picked: picked ? runDetail(picked) : null })
    }
    if (request.method !== 'POST') return only(url.pathname === '/api/tools/runs' ? 'GET, POST' : 'POST')
    const body = await readRepositoryInput(request, 16_384)
    if (!body) return json({ message: 'This request could not be read.' }, 400)
    if (url.pathname === '/api/tools/runs') return json({ run: runRow(await tools.start(body)) }, 202)
    if (url.pathname === '/api/tools/runs/cancel') {
      tools.runs.cancel(body.runId)
      return json({ stopping: true }, 202)
    }
    if (typeof body.action !== 'string' || !['apply', 'test', 'commit', 'remove'].includes(body.action))
      return json({ message: 'Choose what to do with this fix.' }, 400)
    return json(await tools.runs.fix(body.action as FixAction, body), body.action === 'test' ? 202 : 200)
  }
  catch (error) {
    if (error instanceof RunError) return json({ message: error.message }, error.status)
    return json({ message: redact(error instanceof Error ? error.message : String(error)) }, 502)
  }
}
