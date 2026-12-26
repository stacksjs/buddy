/**
 * Multi-forge source-control adapters (GitHub, GitLab, Forgejo/Gitea,
 * Bitbucket SSH/HTTPS, Azure DevOps, GitCafe, TanStack Source, Cursor Origin),
 * combined multi-repo pull request planning, and PR quick actions.
 */

export type ForgeKind =
  | 'github'
  | 'gitlab'
  | 'forgejo'
  | 'bitbucket'
  | 'azure-devops'
  | 'gitcafe'
  | 'tanstack-source'
  | 'cursor-origin'

export interface ParsedForgeRemote {
  forge: ForgeKind
  host: string
  owner: string
  repo: string
  project?: string
  pullRequestUrl: (number: number) => string
  compareUrl: (base: string, head: string) => string
}

export function parseForgeRemote(rawUrl: string): ParsedForgeRemote | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null

  let host = ''
  let path = ''
  const sshMatch = /^(?:ssh:\/\/)?(?:[^@\s]+@)?([a-z0-9.-]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/i.exec(trimmed)
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      host = parsed.hostname.toLowerCase()
      path = parsed.pathname.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
    }
    catch {
      return null
    }
  }
  else if (sshMatch) {
    host = sshMatch[1]!.toLowerCase()
    path = sshMatch[2]!.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
  }
  else {
    return null
  }

  // Azure DevOps HTTPS: dev.azure.com/{org}/{project}/_git/{repo}
  // Azure DevOps SSH: ssh.dev.azure.com:v3/{org}/{project}/{repo}
  if (host === 'dev.azure.com' || host === 'ssh.dev.azure.com' || host.endsWith('.visualstudio.com')) {
    const azureHttps = /^([^/]+)\/([^/]+)\/_git\/([^/]+)$/i.exec(path)
    const azureSsh = /^v3\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(path)
    const match = azureHttps ?? azureSsh
    if (!match) return null
    const [, org, project, repo] = match
    return {
      forge: 'azure-devops',
      host: 'dev.azure.com',
      owner: org!,
      project: project!,
      repo: repo!,
      pullRequestUrl: n => `https://dev.azure.com/${org}/${project}/_git/${repo}/pullrequest/${n}`,
      compareUrl: (base, head) => `https://dev.azure.com/${org}/${project}/_git/${repo}/pullrequestcreate?sourceRef=${encodeURIComponent(head)}&targetRef=${encodeURIComponent(base)}`,
    }
  }

  const segments = path.split('/').filter(Boolean)
  if (segments.length < 2) return null
  const repo = segments.at(-1)!
  const owner = segments.slice(0, -1).join('/')

  if (host === 'github.com' || host.endsWith('.github.com')) {
    return {
      forge: 'github',
      host,
      owner,
      repo,
      pullRequestUrl: n => `https://${host}/${owner}/${repo}/pull/${n}`,
      compareUrl: (base, head) => `https://${host}/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?expand=1`,
    }
  }
  if (host === 'gitlab.com' || host.includes('gitlab')) {
    return {
      forge: 'gitlab',
      host,
      owner,
      repo,
      pullRequestUrl: n => `https://${host}/${owner}/${repo}/-/merge_requests/${n}`,
      compareUrl: (base, head) => `https://${host}/${owner}/${repo}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encodeURIComponent(head)}&merge_request%5Btarget_branch%5D=${encodeURIComponent(base)}`,
    }
  }
  if (host === 'bitbucket.org' || host.includes('bitbucket')) {
    return {
      forge: 'bitbucket',
      host,
      owner,
      repo,
      pullRequestUrl: n => `https://${host}/${owner}/${repo}/pull-requests/${n}`,
      compareUrl: (base, head) => `https://${host}/${owner}/${repo}/pull-requests/new?source=${encodeURIComponent(head)}&dest=${encodeURIComponent(base)}`,
    }
  }
  if (host === 'gitcafe.com' || host.endsWith('.gitcafe.com')) {
    return {
      forge: 'gitcafe',
      host,
      owner,
      repo,
      pullRequestUrl: n => `https://${host}/${owner}/${repo}/pulls/${n}`,
      compareUrl: (base, head) => `https://${host}/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    }
  }
  if (host.includes('tanstack')) {
    return {
      forge: 'tanstack-source',
      host,
      owner,
      repo,
      pullRequestUrl: n => `https://${host}/${owner}/${repo}/pulls/${n}`,
      compareUrl: (base, head) => `https://${host}/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    }
  }
  if (host.includes('cursor')) {
    return {
      forge: 'cursor-origin',
      host,
      owner,
      repo,
      pullRequestUrl: n => `https://${host}/${owner}/${repo}/pulls/${n}`,
      compareUrl: (base, head) => `https://${host}/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    }
  }

  return {
    forge: 'forgejo',
    host,
    owner,
    repo,
    pullRequestUrl: n => `https://${host}/${owner}/${repo}/pulls/${n}`,
    compareUrl: (base, head) => `https://${host}/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
  }
}

export interface CombinedPrRepoInput {
  label: string
  remoteUrl: string
  branch: string
  baseBranch: string
  aheadCommits: number
  title?: string
}

export interface CombinedPrPlanItem {
  label: string
  forge: ForgeKind
  repository: string
  branch: string
  baseBranch: string
  title: string
  body: string
  compareUrl: string
}

/** Plan coordinated pull requests across multiple changed repositories in one project. */
export function planCombinedPullRequests(
  repos: readonly CombinedPrRepoInput[],
  sharedTitle: string,
  issueReference?: string,
): CombinedPrPlanItem[] {
  const eligible = repos.filter(r => r.aheadCommits > 0 && r.branch !== r.baseBranch)
  const parsed = eligible.flatMap((repo) => {
    const remote = parseForgeRemote(repo.remoteUrl)
    return remote ? [{ repo, remote }] : []
  })
  const siblingSummary = parsed.length > 1
    ? '\n\nRelated repositories:\n' + parsed.map(item => `- ${item.repo.label} (${item.remote.owner}/${item.remote.repo} on ${item.repo.branch})`).join('\n')
    : ''
  const issueFooter = issueReference ? `\n\nRefs ${issueReference}` : ''

  return parsed.map(({ repo, remote }) => ({
    label: repo.label,
    forge: remote.forge,
    repository: `${remote.owner}/${remote.repo}`,
    branch: repo.branch,
    baseBranch: repo.baseBranch,
    title: repo.title?.trim() || sharedTitle.trim(),
    body: `Automated multi-repository change for ${repo.label}.${siblingSummary}${issueFooter}`.trim(),
    compareUrl: remote.compareUrl(repo.baseBranch, repo.branch),
  }))
}

export type PrQuickActionId = 'approve' | 'merge' | 'update-branch' | 'delete-branch' | 'open-checks'

export interface PrRowState {
  state: 'open' | 'closed' | 'merged'
  isDraft: boolean
  isAuthor: boolean
  canMerge: boolean
  behindBase: boolean
  hasFailingChecks: boolean
  canDeleteBranch: boolean
}

/** Compute contextual quick actions for a pull request list row. */
export function prRowQuickActions(pr: PrRowState): PrQuickActionId[] {
  const actions: PrQuickActionId[] = []
  if (pr.hasFailingChecks) actions.push('open-checks')
  if (pr.state === 'open') {
    if (!pr.isAuthor && !pr.isDraft) actions.push('approve')
    if (pr.behindBase) actions.push('update-branch')
    if (pr.canMerge && !pr.isDraft && !pr.hasFailingChecks) actions.push('merge')
  }
  else if (pr.canDeleteBranch) {
    actions.push('delete-branch')
  }
  return actions
}
