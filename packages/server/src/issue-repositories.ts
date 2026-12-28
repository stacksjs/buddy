import type { WorkspaceState } from '@harness/engine'
import process from 'node:process'
import type { TeaIssueTarget } from './forgejo-tea'
import { azureDevOpsIssueProject, gitLabProject, issueReference } from '@harness/contract'
import { forgejoTeaLogins, forgejoTeaTarget } from './forgejo-tea'
import { trustedProjectGitRemotes } from './github-workspace-repositories'
import { jiraIssueBindingsFor } from './jira-issues'
import { linearIssueBindingsFor } from './linear-issues'
import { repositoryFromRemote } from './prompt-links'

type Target = { key: string, name: string, path: string, workspace: WorkspaceState }
export type GitHubIssueRepository = Target & { tracker: 'github' }
export type GitLabIssueRepository = Target & { tracker: 'gitlab', host: string }
export type ForgejoIssueRepository = Target & TeaIssueTarget & { tracker: 'forgejo' }
export type AzureDevOpsIssueRepository = Target & { tracker: 'azure-devops', host: 'dev.azure.com', organization: string, project: string }
export type LinearIssueRepository = Target & {
  tracker: 'linear', host: 'linear.app', organization: string, team: string, credentialFile: string
}
export type JiraIssueRepository = Target & {
  tracker: 'jira', host: string, organization: string, project: string, email: string, viewer: string, credentialFile: string
}
export type WritableIssueRepository = GitHubIssueRepository | GitLabIssueRepository | ForgejoIssueRepository | AzureDevOpsIssueRepository
export type IssueRepository = WritableIssueRepository | LinearIssueRepository | JiraIssueRepository

type RemoteProject = { host: string, name: string }

export function issueReferenceForSelection(source: string | null, number: number) {
  const key = source?.toLowerCase() ?? ''
  const hosted = /^(gitlab|forgejo|azure-devops|linear|jira):([^/]+)\/(.+)$/u.exec(key)
  return issueReference(hosted
    ? { tracker: hosted[1], host: hosted[2], repository: hosted[3], number }
    : { tracker: 'github', repository: key, number })
}

export function azureDevOpsRemote(remote: string) {
  const scp = /^git@(ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com):(.+)$/iu.exec(remote)
  try {
    const url = new URL(scp ? 'ssh://git@' + scp[1] + '/' + scp[2] : remote)
    if (url.port || url.password || url.search || url.hash) return null
    const parts = url.pathname.slice(1).replace(/\/$/u, '').split('/').map(decodeURIComponent)
    if (parts.some(part => !part || part.includes('/'))) return null
    if (url.protocol === 'ssh:' && ['ssh.dev.azure.com', 'vs-ssh.visualstudio.com'].includes(url.hostname)
      && parts.length === 4 && parts[0] === 'v3') return azureDevOpsIssueProject(parts[1], parts[2])
    if (url.protocol !== 'https:') return null
    if (url.hostname === 'dev.azure.com' && parts.length === 4 && parts[2] === '_git')
      return azureDevOpsIssueProject(parts[0], parts[1])
    const legacy = /^([a-z\d-]+)\.visualstudio\.com$/iu.exec(url.hostname)
    if (!legacy) return null
    const path = parts[0]?.toLowerCase() === 'defaultcollection' ? parts.slice(1) : parts
    return path.length === 3 && path[1] === '_git' ? azureDevOpsIssueProject(legacy[1], path[0]) : null
  }
  catch { return null }
}

export function gitLabRemote(remote: string): RemoteProject | null {
  const scp = /^git@([^/:]+):(.+)$/u.exec(remote)
  const location = scp ? 'ssh://git@' + scp[1] + '/' + scp[2] : remote
  let url: URL
  try { url = new URL(location) }
  catch { return null }
  if (!['https:', 'http:', 'ssh:'].includes(url.protocol) || url.search || url.hash) return null
  const name = url.pathname.replace(/^\//u, '').replace(/\/$/u, '').replace(/\.git$/iu, '')
  const project = gitLabProject(url.host, name)
  return project ? { host: project.host, name } : null
}

export function defaultGitLabIssueHost() {
  const host = process.env.GITLAB_HOST || process.env.GITLAB_URI || process.env.GITLAB_URL || process.env.GL_HOST || 'gitlab.com'
  return gitLabProject(host.trim().replace(/^https?:\/\//iu, '').replace(/\/$/u, ''), 'sample/project')?.host
}

export function gitLabCli() {
  return Bun.which('glab', { PATH: process.env.PATH })
}

async function authenticatedGitLabHosts(signal: AbortSignal) {
  const glab = gitLabCli()
  if (!glab) return []
  try {
    const child = Bun.spawn([glab, 'auth', 'status'], { env: process.env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', signal, timeout: 4_000 })
    const [output, diagnostics, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    if (child.signalCode || (exit !== 0 && exit !== 1)) return null
    const hosts = new Set<string>()
    // glab groups authentication status beneath each configured host.
    for (const line of (output + '\n' + diagnostics).split('\n')) {
      const match = /Logged in to ([^\s]+) as\s+[^\s]+/iu.exec(line)
      const host = gitLabProject(match?.[1], 'sample/project')?.host
      if (host) hosts.add(host)
    }
    return [...hosts]
  }
  catch { return null }
}

export async function trustedIssueProjects(workspaces: Iterable<WorkspaceState>, profile: number, signal: AbortSignal) {
  const projects = await trustedProjectGitRemotes(workspaces, profile, signal)
  const hosts = new Set(['gitlab.com'])
  const defaultHost = defaultGitLabIssueHost()
  if (defaultHost) hosts.add(defaultHost)
  const knownRemotes = projects.map(({ workspace, remotes }) => ({
    workspace,
    remotes: remotes.map(({ path, url }) => ({ path, url, github: repositoryFromRemote(url), azure: azureDevOpsRemote(url), gitlab: gitLabRemote(url) })),
  }))
  const needsGitLabScan = knownRemotes.some(project =>
    project.remotes.some(remote => !remote.github && !remote.azure && remote.gitlab && !hosts.has(remote.gitlab.host)))
  const gitlabHosts = needsGitLabScan ? await authenticatedGitLabHosts(signal) : []
  for (const host of gitlabHosts ?? []) hosts.add(host)
  const hasOtherRemote = knownRemotes.some(project => project.remotes.some(remote => !remote.github && !remote.azure && (!remote.gitlab || !hosts.has(remote.gitlab.host))))
  const tea = hasOtherRemote ? await forgejoTeaLogins(signal) : []
  return knownRemotes.map(({ workspace, remotes }) => {
    const repositories = new Map<string, IssueRepository>()
    const discoveryFailures = new Set<'forgejo' | 'gitlab'>()
    for (const { github, azure, gitlab, path, url } of remotes) {
      if (github) {
        const key = github.toLowerCase()
        if (!repositories.has(key)) repositories.set(key, { tracker: 'github', key, name: github, path, workspace })
      }
      else if (azure) {
        const key = 'azure-devops:dev.azure.com/' + azure.repository
        if (!repositories.has(key)) repositories.set(key, {
          tracker: 'azure-devops', host: 'dev.azure.com', key, name: azure.repository,
          organization: azure.organization, project: azure.project, path, workspace,
        })
      }
      else if (gitlab && hosts.has(gitlab.host)) {
        const key = 'gitlab:' + gitlab.host + '/' + gitlab.name.toLowerCase()
        if (!repositories.has(key)) repositories.set(key, { tracker: 'gitlab', key, ...gitlab, path, workspace })
      }
      else {
        const forgejo = tea && forgejoTeaTarget(url, tea)
        if (!forgejo) {
          if (gitlab && gitlabHosts === null) discoveryFailures.add('gitlab')
          if (tea === null) discoveryFailures.add('forgejo')
          continue
        }
        const key = 'forgejo:' + forgejo.host + '/' + forgejo.name.toLowerCase()
        if (!repositories.has(key)) repositories.set(key, { tracker: 'forgejo', key, ...forgejo, path, workspace })
      }
    }
    for (const binding of [...linearIssueBindingsFor(workspace), ...jiraIssueBindingsFor(workspace)]) repositories.set(binding.key, binding)
    return { workspace, repositories, discoveryFailures }
  })
}

export function mergeIssueRepositories(projects: Iterable<{ repositories: Map<string, IssueRepository> }>) {
  const repositories = new Map<string, IssueRepository>()
  for (const project of projects) {
    for (const [key, repository] of project.repositories) {
      if (!repositories.has(key)) repositories.set(key, repository)
    }
  }
  return repositories
}

export async function trustedIssueRepositories(workspaces: Iterable<WorkspaceState>, profile: number, signal: AbortSignal) {
  return mergeIssueRepositories(await trustedIssueProjects(workspaces, profile, signal))
}
