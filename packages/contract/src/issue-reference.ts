export interface GitHubIssueReference {
  tracker: 'github'
  repository: string
  number: number
}

const repositoryPattern = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d._-]{1,100}$/iu

export function githubIssueReference(value: unknown): GitHubIssueReference | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Partial<GitHubIssueReference>
  const { tracker, repository, number } = candidate
  return tracker === 'github' && typeof repository === 'string' && repositoryPattern.test(repository)
    && !/\/\.+$/u.test(repository) && typeof number === 'number' && Number.isSafeInteger(number) && number > 0
    ? { tracker, repository: repository.toLowerCase(), number } : null
}

export function parseGitHubIssueUrl(value: string): GitHubIssueReference | null {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)$/iu.exec(value)
  return match ? githubIssueReference({ tracker: 'github', repository: match[1], number: Number(match[2]) }) : null
}

export function githubIssueUrl(issue: GitHubIssueReference): string {
  return 'https://github.com/' + issue.repository + '/issues/' + issue.number
}

export function sameGitHubIssue(left: GitHubIssueReference, right: GitHubIssueReference): boolean {
  return left.tracker === right.tracker && left.repository === right.repository && left.number === right.number
}

export interface GitLabIssueReference {
  tracker: 'gitlab'
  host: string
  repository: string
  number: number
}
export interface ForgejoIssueReference {
  tracker: 'forgejo'
  host: string
  repository: string
  number: number
}

export interface AzureDevOpsIssueReference {
  tracker: 'azure-devops'
  host: 'dev.azure.com'
  repository: string
  number: number
}

export interface LinearIssueReference {
  tracker: 'linear'
  host: 'linear.app'
  repository: string
  number: number
}

/** `host` is the site, such as `acme.atlassian.net`, and `repository` the project key in lower case. */
export interface JiraIssueReference {
  tracker: 'jira'
  host: string
  repository: string
  number: number
}

export type IssueReference = GitHubIssueReference | GitLabIssueReference | ForgejoIssueReference | AzureDevOpsIssueReference | LinearIssueReference | JiraIssueReference

export function jiraIssueProject(site: unknown, project: unknown) {
  if (typeof site !== 'string' || !/^[a-z\d][a-z\d-]{0,62}\.atlassian\.net$/iu.test(site)
    || typeof project !== 'string' || !/^[a-z][a-z\d_]{0,49}$/iu.test(project)) return null
  return { host: site.toLowerCase(), project: project.toUpperCase(), repository: project.toLowerCase() }
}

export function linearIssueTeam(workspace: unknown, team: unknown) {
  if (typeof workspace !== 'string' || !/^[a-z\d][a-z\d-]{0,79}$/iu.test(workspace)
    || typeof team !== 'string' || !/^[a-z][a-z\d_]{0,49}$/iu.test(team)) return null
  return { workspace: workspace.toLowerCase(), team: team.toUpperCase(), repository: workspace.toLowerCase() + '/' + team.toLowerCase() }
}

const invalidAzureDevOpsProjectCharacters = /^[@-]|^\.+$|[\p{Cc}\p{Cs}\\/:*?"<>;#$%,+=\[\]{}|]/u

export function azureDevOpsIssueProject(organization: unknown, project: unknown) {
  if (typeof organization !== 'string' || !/^[a-z\d][a-z\d-]{0,49}$/iu.test(organization)
    || typeof project !== 'string' || !project || project !== project.trim() || project.length > 64
    || invalidAzureDevOpsProjectCharacters.test(project)) return null
  return { organization: organization.toLowerCase(), project, repository: organization.toLowerCase() + '/' + project.toLowerCase() }
}

export function gitLabProject(host: unknown, repository: unknown) {
  if (typeof host !== 'string' || typeof repository !== 'string' || host.length > 253 || repository.length > 512
    || !/^[a-z\d](?:[a-z\d.-]*[a-z\d])?(?::[1-9]\d{0,4})?$/iu.test(host)
    || !/^[a-z\d._-]+(?:\/[a-z\d._-]+)+$/iu.test(repository) || repository.split('/').some(part => /^\.+$/u.test(part))) return null
  return { host: host.toLowerCase(), repository: repository.toLowerCase() }
}

export function issueReference(value: unknown): IssueReference | null {
  const github = githubIssueReference(value)
  if (github || !value || typeof value !== 'object') return github
  const candidate = value as Partial<GitLabIssueReference | ForgejoIssueReference | AzureDevOpsIssueReference | LinearIssueReference | JiraIssueReference>
  if (candidate.tracker === 'azure-devops') {
    const [organization, projectName, extra] = typeof candidate.repository === 'string' ? candidate.repository.split('/') : []
    const project = extra === undefined && azureDevOpsIssueProject(organization, projectName)
    const number = candidate.number
    return project && candidate.host === 'dev.azure.com' && typeof number === 'number'
      && Number.isInteger(number) && number > 0 && number <= 2_147_483_647
      ? { tracker: candidate.tracker, host: candidate.host, repository: project.repository, number } : null
  }
  if (candidate.tracker === 'linear') {
    const [workspace, team, extra] = typeof candidate.repository === 'string' ? candidate.repository.split('/') : []
    const binding = extra === undefined && linearIssueTeam(workspace, team)
    const number = candidate.number
    return binding && candidate.host === 'linear.app' && typeof number === 'number'
      && Number.isSafeInteger(number) && number > 0
      ? { tracker: candidate.tracker, host: candidate.host, repository: binding.repository, number } : null
  }
  if (candidate.tracker === 'jira') {
    const binding = jiraIssueProject(candidate.host, candidate.repository)
    const number = candidate.number
    return binding && typeof number === 'number' && Number.isSafeInteger(number) && number > 0
      ? { tracker: candidate.tracker, host: binding.host, repository: binding.repository, number } : null
  }
  const project = gitLabProject(candidate.host, candidate.repository)
  const { tracker, number } = candidate
  return project && (tracker === 'gitlab' || (tracker === 'forgejo' && project.host !== 'github.com'))
    && typeof number === 'number' && Number.isSafeInteger(number) && number > 0
    ? { tracker, ...project, number } : null
}

export function parseIssueUrl(value: string): IssueReference | null {
  const github = parseGitHubIssueUrl(value)
  if (github) return github
  const linear = /^https:\/\/linear\.app\/([^/?#]+)\/issue\/([a-z][a-z\d_]*)-([1-9]\d*)(?:\/[^/?#]+)?$/iu.exec(value)
  if (linear) return issueReference({ tracker: 'linear', host: 'linear.app', repository: linear[1] + '/' + linear[2], number: Number(linear[3]) })
  const jira = /^https:\/\/([^/?#]+)\/browse\/([a-z][a-z\d_]*)-([1-9]\d*)$/iu.exec(value)
  if (jira) return issueReference({ tracker: 'jira', host: jira[1], repository: jira[2], number: Number(jira[3]) })
  const azure = /^https:\/\/(?:dev\.azure\.com\/([^/?#]+)|([a-z\d-]+)\.visualstudio\.com)\/([^/?#]+)\/_workitems\/edit\/([1-9]\d*)$/iu.exec(value)
  if (azure) {
    try {
      return issueReference({ tracker: 'azure-devops', host: 'dev.azure.com',
        repository: (azure[1] ?? azure[2]) + '/' + decodeURIComponent(azure[3]!), number: Number(azure[4]) })
    }
    catch { return null }
  }
  const match = /^https:\/\/([^/]+)\/(.+)\/-\/(?:issues|work_items)\/([1-9]\d*)$/iu.exec(value)
  return match ? issueReference({ tracker: 'gitlab', host: match[1], repository: match[2], number: Number(match[3]) }) : null
}

export function parseForgejoIssueUrl(value: string): ForgejoIssueReference | null {
  const match = /^https:\/\/([^/]+)\/(.+)\/issues\/([1-9]\d*)$/iu.exec(value)
  const issue = match && issueReference({ tracker: 'forgejo', host: match[1], repository: match[2], number: Number(match[3]) })
  return issue && issue.tracker === 'forgejo' ? issue : null
}

export function issueRepositoryKey(issue: IssueReference): string {
  return issue.tracker === 'github' ? issue.repository : issue.tracker + ':' + issue.host + '/' + issue.repository
}

export function issueUrl(issue: IssueReference): string {
  if (issue.tracker === 'github') return githubIssueUrl(issue)
  if (issue.tracker === 'linear') {
    const [workspace, team] = issue.repository.split('/')
    return 'https://linear.app/' + workspace + '/issue/' + team!.toUpperCase() + '-' + issue.number
  }
  if (issue.tracker === 'jira') return 'https://' + issue.host + '/browse/' + issue.repository.toUpperCase() + '-' + issue.number
  if (issue.tracker === 'azure-devops')
    return 'https://dev.azure.com/' + issue.repository.split('/').map(encodeURIComponent).join('/') + '/_workitems/edit/' + issue.number
  return 'https://' + issue.host + '/' + issue.repository + (issue.tracker === 'gitlab' ? '/-/issues/' : '/issues/') + issue.number
}

export function sameIssue(left: IssueReference, right: IssueReference): boolean {
  return issueRepositoryKey(left) === issueRepositoryKey(right) && left.number === right.number
}
