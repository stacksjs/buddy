/**
 * Buddies Board & Overseer orchestrator store, native thread projection,
 * git identity guard, external buddy seam, and SSE hub.
 *
 * Merges live native Buddy threads from `HarnessState` with external reporting
 * buddies (Antigravity, Claude Code, Codex) into four focus lanes:
 *   - urgent: awaiting approval, awaiting input, failed turn, or external question
 *   - active: writing code / turn streaming
 *   - cli: running background tools, builds, tests, or subagents
 *   - done: idle and ready for the next prompt
 */

import type { HarnessEvent } from '@buddy/contract'
import { providerNames, threadDisplayTitle } from '@buddy/contract'
import type { HarnessState, SessionState, TurnState } from '@buddy/engine'
import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { workspaceGitEnvironment } from './git-environment'

export type BuddyFocusLane = 'urgent' | 'active' | 'cli' | 'done'
export type BuddyHomeLane = 'active' | 'semibg' | 'bg'
export type BuddyWorkMode = 'coding' | 'cli' | 'question' | 'done'
export type BuddyOrigin = 'chris' | 'self'
export type BuddySource = 'native' | 'external'
export type OverseerLevel = 'info' | 'warn' | 'urgent' | 'done'
export type WorkdayItemStatus = 'shipped' | 'in-progress' | 'blocked'
export type RuleCategory = 'git' | 'commits' | 'stack' | 'workflow' | 'general'

export const EXPECTED_GIT_NAME = 'glennmichael123'
export const EXPECTED_GIT_EMAIL = 'gtorregosa@gmail.com'

let cachedGlobalGitIdentity: { name: string | null, email: string | null } | null = null

function readGlobalGitIdentity(): { name: string | null, email: string | null } {
  if (cachedGlobalGitIdentity) return cachedGlobalGitIdentity
  const env = workspaceGitEnvironment()
  const read = (key: string): string | null => {
    try {
      const proc = Bun.spawnSync(['git', 'config', '--global', '--get', key], {
        env,
        stdout: 'pipe',
        stderr: 'ignore',
      })
      const value = proc.exitCode === 0 ? proc.stdout.toString().trim() : ''
      return value || null
    }
    catch {
      return null
    }
  }
  cachedGlobalGitIdentity = { name: read('user.name'), email: read('user.email') }
  return cachedGlobalGitIdentity
}

/**
 * Resolve the expected git author/committer identity from environment overrides
 * (`BUDDY_EXPECTED_GIT_NAME`, `BUDDY_EXPECTED_GIT_EMAIL`), falling back to the
 * host's global git config and finally the legacy default constants.
 */
export function resolveExpectedGitIdentity(
  env: Record<string, string | undefined> = process.env,
): { name: string, email: string } {
  const envName = env.BUDDY_EXPECTED_GIT_NAME?.trim()
  const envEmail = env.BUDDY_EXPECTED_GIT_EMAIL?.trim()
  if (envName && envEmail)
    return { name: envName, email: envEmail }

  const globalId = readGlobalGitIdentity()
  return {
    name: envName || globalId.name || EXPECTED_GIT_NAME,
    email: envEmail || globalId.email || EXPECTED_GIT_EMAIL,
  }
}

const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql'
const GITHUB_FETCH_TIMEOUT_MS = 4_500

const DAILY_COMMITS_QUERY = `
query($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    contributionsCollection(from: $from, to: $to) {
      totalCommitContributions
      restrictedContributionsCount
      commitContributionsByRepository(maxRepositories: 100) {
        repository {
          name
          nameWithOwner
        }
        contributions {
          totalCount
        }
      }
    }
  }
}`

const MAX_EVENTS = 100
const MAX_OVERSEER_NOTES = 40
const MAX_WORKDAY_ITEMS = 60
const GIT_INSPECT_TTL_MS = 15_000

const HOME_LANES = new Set<BuddyHomeLane>(['active', 'semibg', 'bg'])
const OVERSEER_LEVELS = new Set<OverseerLevel>(['info', 'warn', 'urgent', 'done'])
const RULE_CATEGORIES = new Set<RuleCategory>(['git', 'commits', 'stack', 'workflow', 'general'])
const WORKDAY_STATUSES = new Set<WorkdayItemStatus>(['shipped', 'in-progress', 'blocked'])

const EDITOR_TOOL_NAMES = new Set([
  'edit',
  'write',
  'multiedit',
  'replace',
  'patch',
  'apply_patch',
  'createfile',
  'updatefile',
  'notebookedit',
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace',
  'str_replace_editor',
])

export interface BuddySuggestion {
  summary: string
  prompt: string
  author: string
  updatedAt: number
}

export interface BuddyCard {
  id: string
  source: BuddySource
  sessionId?: number
  threadHref?: string
  workspaceId?: number
  profileId?: number
  lane: BuddyFocusLane
  homeLane: BuddyHomeLane
  mode: BuddyWorkMode
  modeDetail: string
  app: string
  title: string
  dir: string
  branch?: string
  model: string
  origin: BuddyOrigin
  originLabel: string
  done: string
  next: string
  blocking: string | null
  suggestion: BuddySuggestion | null
  commitsToday: number
  authorOk: boolean
  authorIssues: string[]
  startedAt: number
  updatedAt: number
}

export interface BuddyEvent {
  id: string
  ts: number
  lane: BuddyFocusLane
  mode: BuddyWorkMode
  source: BuddySource
  app: string
  model: string
  summary: string
}

export interface OverseerNote {
  id: string
  ts: number
  level: OverseerLevel
  author: string
  title: string
  body: string
  buddyId?: string
  app?: string
}

export interface StandingRule {
  id: string
  category: RuleCategory
  text: string
  createdAt: number
  updatedAt: number
}

export interface WorkdayProgressItem {
  id: string
  app: string
  summary: string
  status: WorkdayItemStatus
  detail?: string
  buddies?: string[]
}

export interface WorkdayProgress {
  date: string
  headline: string
  overview?: string
  items: WorkdayProgressItem[]
  author: string
  updatedAt: number
}

export interface RepoCommitBreakdown {
  repo: string
  fullName?: string
  commits: number
}

export interface GitHubCommitsSnapshot {
  login: string
  date: string
  totalCommits: number
  byRepo: Record<string, number>
  byRepoFullName?: Record<string, string>
  fetchedAt: number
}

export interface BuddiesBoardTotals {
  total: number
  nativeCount: number
  externalCount: number
  urgent: number
  active: number
  cli: number
  done: number
  commitsToday: number
  commitsSource: 'github' | 'local'
  githubLogin?: string
  suggestionsReady: number
  authorWarnings: number
}

export interface BuddiesBoardState {
  buddies: BuddyCard[]
  events: BuddyEvent[]
  overseerNotes: OverseerNote[]
  workday: WorkdayProgress | null
  commitsByRepo: RepoCommitBreakdown[]
  rules: StandingRule[]
  totals: BuddiesBoardTotals
  serverTime: number
}

export interface GitWorkspaceInspection {
  isRepo: boolean
  app: string
  dir: string
  branch?: string
  commitsToday: number
  authorOk: boolean
  authorIssues: string[]
}

export interface ExternalBuddyReportPayload {
  id?: string
  runId?: string
  buddyId?: string
  lane?: string
  mode?: string
  modeDetail?: string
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
  blocking?: string | null
  commitsToday?: number
  authorOk?: boolean
  authorIssues?: string[]
}

export interface ExternalBuddyLeavePayload {
  id?: string
  runId?: string
  buddyId?: string
  app?: string
  dir?: string
  model?: string
  commitsToday?: number
}

export interface OverseerNotePayload {
  level?: OverseerLevel
  author?: string
  title: string
  body: string
  replace?: boolean
  buddyId?: string
  runId?: string
  app?: string
}

export interface BuddySuggestionPayload {
  buddyId?: string
  runId?: string
  sessionId?: number
  app?: string
  summary: string
  prompt: string
  author?: string
}

export interface WorkdayProgressPayload {
  headline?: string
  overview?: string
  items: Array<{
    id?: string
    app: string
    summary: string
    status?: WorkdayItemStatus | string
    detail?: string
    buddies?: string[]
  }>
  author?: string
  append?: boolean
}

export interface CreateStandingRulePayload {
  text: string
  category?: RuleCategory | string
}

export interface UpdateStandingRulePayload {
  text?: string
  category?: RuleCategory | string
}

export const DEFAULT_STANDING_RULES: ReadonlyArray<{ id: string, category: RuleCategory, text: string }> = [
  {
    id: 'rule-git-identity',
    category: 'git',
    text: 'Commit and rebase with your configured git author and committer identity, with no Co-Authored-By trailers. Verify with git log --format="%h %an <%ae> | %cn <%ce> | %s" origin/main..HEAD before pushing.',
  },
  {
    id: 'rule-commit-discipline',
    category: 'commits',
    text: 'Use conventional commit messages (feat:, fix:, style:, test:, docs:, chore:) at clean boundaries. Never force-push.',
  },
  {
    id: 'rule-stack-tooling',
    category: 'stack',
    text: 'Use STX templates with callable signals (no vanilla JS var/document.*/window.*) and Crosswind utility classes with i-hugeicons-* icons. Lint with pickier (./buddy lint), never eslint directly.',
  },
  {
    id: 'rule-typography-sequential',
    category: 'workflow',
    text: 'Never emit em-dashes or separator en-dashes in copy, comments, docs, or commits. Run installs, lint, typecheck, tests, and browser checks sequentially.',
  },
  {
    id: 'rule-upward-abstraction',
    category: 'workflow',
    text: 'Abstract framework bugs or missing capabilities upward into stacks, stx, or craft instead of leaving local app workarounds.',
  },
]

export function nativeBuddyId(sessionId: number): string {
  return `native-${sessionId}`
}

export function parseNativeSessionId(buddyId: string): number | null {
  const match = /^native-(\d+)$/u.exec(buddyId.trim())
  if (!match) return null
  const id = Number(match[1])
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export function localDateKey(now = Date.now()): string {
  const date = new Date(now)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function localDayBoundsIso(now = Date.now()): { dateKey: string, from: string, to: string } {
  const d = new Date(now)
  const dateKey = localDateKey(now)
  const offsetMin = -d.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absMin = Math.abs(offsetMin)
  const hh = String(Math.floor(absMin / 60)).padStart(2, '0')
  const mm = String(absMin % 60).padStart(2, '0')
  const tz = `${sign}${hh}:${mm}`
  return {
    dateKey,
    from: `${dateKey}T00:00:00${tz}`,
    to: `${dateKey}T23:59:59${tz}`,
  }
}

export function resolveBuddyGitHubLogin(explicit?: string): string {
  return explicit?.trim()
    || process.env.BUDDY_GITHUB_LOGIN?.trim()
    || EXPECTED_GIT_NAME
}

export async function resolveBuddyGitHubToken(login = resolveBuddyGitHubLogin()): Promise<string | null> {
  const envToken = process.env.BUDDY_GITHUB_TOKEN?.trim()
    || process.env.GH_TOKEN?.trim()
    || process.env.GITHUB_TOKEN?.trim()
  if (envToken)
    return envToken

  const env = workspaceGitEnvironment()
  const candidates = [
    ['gh', 'auth', 'token', '--user', login],
    ['gh', 'auth', 'token'],
  ]
  for (const cmd of candidates) {
    try {
      const proc = Bun.spawn(cmd, { env, stdout: 'pipe', stderr: 'ignore' })
      const token = (await new Response(proc.stdout).text()).trim()
      if (await proc.exited === 0 && token) return token
    }
    catch {
      // gh CLI unavailable
    }
  }
  return null
}

interface GraphQLCommitsResponse {
  data?: {
    user?: {
      contributionsCollection?: {
        totalCommitContributions?: number
        restrictedContributionsCount?: number
        commitContributionsByRepository?: Array<{
          repository?: {
            name?: string
            nameWithOwner?: string
          }
          contributions?: {
            totalCount?: number
          }
        }>
      }
    }
  }
}

export function parseBuddyGitHubCommitsResponse(
  payload: GraphQLCommitsResponse,
  login: string,
  dateKey: string,
  now = Date.now(),
): GitHubCommitsSnapshot | null {
  const collection = payload?.data?.user?.contributionsCollection
  if (!collection || typeof collection.totalCommitContributions !== 'number')
    return null

  const restricted = typeof collection.restrictedContributionsCount === 'number'
    ? Math.max(0, collection.restrictedContributionsCount)
    : 0
  const totalCommits = Math.max(0, Math.floor(collection.totalCommitContributions) + Math.floor(restricted))

  const byRepo: Record<string, number> = {}
  const byRepoFullName: Record<string, string> = {}
  for (const entry of collection.commitContributionsByRepository ?? []) {
    const repoName = entry?.repository?.name?.trim().toLowerCase()
    const fullName = entry?.repository?.nameWithOwner?.trim()
    const count = entry?.contributions?.totalCount
    if (repoName && typeof count === 'number' && count > 0) {
      byRepo[repoName] = Math.max(byRepo[repoName] ?? 0, Math.floor(count))
      if (fullName)
        byRepoFullName[repoName] = fullName
    }
  }

  return {
    login,
    date: dateKey,
    totalCommits,
    byRepo,
    ...(Object.keys(byRepoFullName).length > 0 ? { byRepoFullName } : {}),
    fetchedAt: now,
  }
}

export async function fetchBuddyGitHubCommitsToday(options: {
  login?: string
  token?: string | null
  now?: number
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
} = {}): Promise<GitHubCommitsSnapshot | null> {
  if (process.env.BUDDY_DISABLE_GITHUB === '1')
    return null

  const login = resolveBuddyGitHubLogin(options.login)
  const token = options.token !== undefined ? options.token : await resolveBuddyGitHubToken(login)
  if (!token)
    return null

  const now = options.now ?? Date.now()
  const { dateKey, from, to } = localDayBoundsIso(now)
  const doFetch = options.fetchImpl ?? fetch

  try {
    const res = await doFetch(GITHUB_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': 'stacksjs-buddy',
      },
      body: JSON.stringify({
        query: DAILY_COMMITS_QUERY,
        variables: { login, from, to },
      }),
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    })

    if (!res.ok)
      return null

    const body = await res.json() as GraphQLCommitsResponse
    return parseBuddyGitHubCommitsResponse(body, login, dateKey, now)
  }
  catch {
    return null
  }
}

export function shortenHomePath(dirPath: string): string {
  const clean = dirPath.trim()
  if (!clean) return ''
  const home = homedir()
  if (home && clean === home) return '~'
  if (home && clean.startsWith(`${home}/`)) return `~${clean.slice(home.length)}`
  return clean
}

export function expandHomePath(dirPath: string): string {
  const clean = dirPath.trim()
  if (clean === '~') return homedir()
  if (clean.startsWith('~/')) return join(homedir(), clean.slice(2))
  return clean
}

export function sanitizeSlug(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  return cleaned.slice(0, 72) || 'buddy'
}

export function computeExternalBuddyId(app: string, dir: string, model: string): string {
  const slug = sanitizeSlug(app || 'buddy').slice(0, 28)
  const digest = createHash('sha256')
    .update(`${app.toLowerCase()}|${dir}|${model.toLowerCase()}`)
    .digest('hex')
    .slice(0, 8)
  return `ext-${slug}-${digest}`
}

export function normalizeRuleCategory(value: unknown): RuleCategory {
  if (typeof value === 'string' && RULE_CATEGORIES.has(value as RuleCategory))
    return value as RuleCategory
  return 'general'
}

export function normalizeWorkdayStatus(raw?: string): WorkdayItemStatus {
  const lowered = (raw ?? '').trim().toLowerCase()
  if (lowered === 'shipped' || lowered === 'done' || lowered === 'completed' || lowered === 'complete')
    return 'shipped'
  if (lowered === 'blocked' || lowered === 'urgent' || lowered === 'stuck')
    return 'blocked'
  if (lowered === 'in-progress' || lowered === 'in_progress' || lowered === 'wip' || lowered === 'active' || lowered === 'cli')
    return 'in-progress'
  return WORKDAY_STATUSES.has(lowered as WorkdayItemStatus) ? (lowered as WorkdayItemStatus) : 'shipped'
}

export function extractRepoNameFromRemote(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim()
  if (!trimmed) return null
  const normalized = trimmed.replace(/\/+$/u, '').replace(/\.git$/iu, '')
  const splitIdx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf(':'))
  const name = splitIdx >= 0 ? normalized.slice(splitIdx + 1) : normalized
  return name.trim() || null
}

function findGitRoot(startDir: string): string | null {
  let current = resolve(startDir)
  while (true) {
    if (existsSync(join(current, '.git')))
      return current
    const parent = dirname(current)
    if (parent === current)
      return null
    current = parent
  }
}

function runGit(args: string[], cwd: string): { ok: boolean, stdout: string } {
  try {
    const proc = Bun.spawnSync(['git', ...args], {
      cwd,
      env: workspaceGitEnvironment(),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return {
      ok: proc.exitCode === 0,
      stdout: proc.stdout.toString().trim(),
    }
  }
  catch {
    return { ok: false, stdout: '' }
  }
}

interface ParsedCommit {
  hash: string
  authorName: string
  authorEmail: string
  committerName: string
  committerEmail: string
  body: string
}

function parseCommitLog(raw: string): ParsedCommit[] {
  if (!raw.trim()) return []
  const commits: ParsedCommit[] = []
  for (const record of raw.split('\x1E')) {
    const trimmed = record.trim()
    if (!trimmed) continue
    const parts = trimmed.split('\x1F')
    if (parts.length < 5) continue
    commits.push({
      hash: parts[0] ?? '',
      authorName: parts[1] ?? '',
      authorEmail: parts[2] ?? '',
      committerName: parts[3] ?? '',
      committerEmail: parts[4] ?? '',
      body: parts.slice(5).join('\x1F'),
    })
  }
  return commits
}

export function checkCommitIdentities(
  commits: ReadonlyArray<ParsedCommit>,
  expectedName = EXPECTED_GIT_NAME,
  expectedEmail = EXPECTED_GIT_EMAIL,
): { ok: boolean, issues: string[] } {
  const issues: string[] = []
  for (const commit of commits) {
    if (
      commit.authorName !== expectedName
      || commit.authorEmail !== expectedEmail
      || commit.committerName !== expectedName
      || commit.committerEmail !== expectedEmail
    ) {
      issues.push(`${commit.hash}: ${commit.authorName} <${commit.authorEmail}> | ${commit.committerName} <${commit.committerEmail}>`)
    }
    if (/co-authored-by:/iu.test(commit.body)) {
      issues.push(`${commit.hash}: contains Co-Authored-By trailer`)
    }
  }
  return { ok: issues.length === 0, issues }
}

export function inspectBuddyGitWorkspace(
  cwd: string,
  now = new Date(),
  expectedName = EXPECTED_GIT_NAME,
  expectedEmail = EXPECTED_GIT_EMAIL,
): GitWorkspaceInspection {
  const resolved = expandHomePath(cwd)
  if (!resolved || !existsSync(resolved)) {
    return {
      isRepo: false,
      app: basename(resolved.replace(/\/+$/u, '')) || 'workspace',
      dir: shortenHomePath(resolved || cwd),
      commitsToday: 0,
      authorOk: true,
      authorIssues: [],
    }
  }

  const gitRoot = findGitRoot(resolved)
  const effectiveDir = gitRoot ?? resolved
  const dir = shortenHomePath(effectiveDir)
  const fallbackApp = basename(effectiveDir.replace(/\/+$/u, '')) || 'workspace'

  if (!gitRoot) {
    return {
      isRepo: false,
      app: fallbackApp,
      dir,
      commitsToday: 0,
      authorOk: true,
      authorIssues: [],
    }
  }

  const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], effectiveDir)
  if (!branchRes.ok) {
    return {
      isRepo: false,
      app: fallbackApp,
      dir,
      commitsToday: 0,
      authorOk: true,
      authorIssues: [],
    }
  }

  const remote = runGit(['remote', 'get-url', 'origin'], effectiveDir)
  const app = (remote.ok && extractRepoNameFromRemote(remote.stdout)) || fallbackApp
  const branch = branchRes.stdout && branchRes.stdout !== 'HEAD' ? branchRes.stdout : undefined

  // With its offset: git reads a bare date in a time zone of its own.
  const since = localDayBoundsIso(now.getTime()).from
  const todayRes = runGit(
    ['log', `--since=${since}`, '--format=%h%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e'],
    effectiveDir,
  )
  const todayCommits = todayRes.ok ? parseCommitLog(todayRes.stdout) : []
  const matchingToday = todayCommits.filter(commit =>
    commit.authorName === expectedName
    || commit.authorEmail === expectedEmail,
  )

  const hasOriginMain = runGit(['rev-parse', '--verify', 'origin/main'], effectiveDir).ok
  let commitsToVerify: ParsedCommit[] = []
  if (hasOriginMain) {
    const unpushed = runGit(
      ['log', 'origin/main..HEAD', '--format=%h%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e'],
      effectiveDir,
    )
    commitsToVerify = unpushed.ok ? parseCommitLog(unpushed.stdout) : []
  }
  else {
    commitsToVerify = todayCommits
  }

  const verified = checkCommitIdentities(commitsToVerify, expectedName, expectedEmail)
  return {
    isRepo: true,
    app,
    dir,
    ...(branch ? { branch } : {}),
    commitsToday: matchingToday.length,
    authorOk: verified.ok,
    authorIssues: verified.issues,
  }
}

function summarizeSnippet(raw: string | undefined, maxLen = 180): string {
  if (!raw) return ''
  const collapsed = raw.replace(/\s+/gu, ' ').trim()
  if (collapsed.length <= maxLen) return collapsed
  return `${collapsed.slice(0, maxLen - 3).trimEnd()}...`
}

export function isCliToolCall(call: Pick<TurnState['toolCalls'][number], 'name'>): boolean {
  const normalized = call.name.trim().toLowerCase()
  return !EDITOR_TOOL_NAMES.has(normalized)
}

function normalizeBlocking(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.toLowerCase() === 'none' || trimmed.toLowerCase() === 'null')
    return null
  return trimmed
}

function looksLikeRunningTask(detail: string | undefined, next: string | undefined): boolean {
  const cleanDetail = (detail ?? '').trim()
  const cleanNext = (next ?? '').trim()

  if (
    cleanDetail
    && !/\b(?:done|idle|complete|completed|finished)\b/iu.test(cleanDetail)
    && /\b(?:running|building|rebuilding|testing|compiling|verifying|watching|polling|in progress|executing|tasks? running)\b/iu.test(cleanDetail)
  ) {
    return true
  }

  if (
    cleanNext
    && !/\b(?:when\s+(?:you|ready)|next\s+prompt|if\s+you\s+want|optional(?:ly)?)\b/iu.test(cleanNext)
    && /^(?:running|rebuilding|building|watching|polling|waiting\s+(?:for|on)\s+(?:background|build|test|tests|zig|bun|ci|runner|task|tasks|subagent|command|workflow|releaser))/iu.test(cleanNext)
  ) {
    return true
  }

  return false
}

function mentionsAppName(text: string, appName: string): boolean {
  const cleanApp = appName.trim()
  if (cleanApp.length < 2) return false
  const escaped = cleanApp.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'iu').test(text)
}

function makeId(prefix: string, now: number): string {
  return `${prefix}-${now}-${Math.random().toString(36).slice(2, 8)}`
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed as T[] : []
  }
  catch {
    return []
  }
}

export function deriveNativeBuddyCard(
  state: HarnessState,
  session: SessionState,
  options: {
    now: number
    suggestion: BuddySuggestion | null
    gitInfo?: GitWorkspaceInspection
  },
): BuddyCard | null {
  const { now, suggestion, gitInfo } = options
  if (session.navigation?.archivedAt) return null
  if (session.navigation?.snoozedUntil && session.navigation.snoozedUntil > now) return null

  const workspace = state.workspaces.get(session.workspaceId)
  const rawPath = session.worktreePath || session.importedCheckoutPath || workspace?.path || ''
  const app = gitInfo?.app || (workspace?.scratch ? 'Scratch' : basename(rawPath.replace(/\/+$/u, '')) || 'Buddy')
  const dir = gitInfo?.dir || shortenHomePath(rawPath) || 'No project'
  const branch = session.branch || gitInfo?.branch
  const title = threadDisplayTitle(session.navigation?.title, session.turns[0]?.prompt)
  const providerLabel = providerNames[session.driverKind] ?? session.driverKind
  const modelDisplay = session.modelName || session.model
  const model = modelDisplay && modelDisplay.toLowerCase() !== providerLabel.toLowerCase()
    ? `${providerLabel} (${modelDisplay})`
    : providerLabel

  const lastTurn = session.turns.at(-1)
  const prevCompleted = [...session.turns].reverse().find(turn => turn.status === 'complete')
  const inFlightTools = lastTurn ? lastTurn.toolCalls.filter(call => call.ok === null) : []
  const cliTool = inFlightTools.find(isCliToolCall)
  const editTool = inFlightTools.find(call => !isCliToolCall(call))
  const runningSubagent = lastTurn?.subagents?.find(sub => sub.status === 'running')

  let lane: BuddyFocusLane
  let mode: BuddyWorkMode
  let modeDetail: string
  let done: string
  let next: string
  let blocking: string | null = null

  if (session.state === 'awaiting-approval' || session.pendingApprovals.length > 0) {
    const firstApproval = session.pendingApprovals[0]
    lane = 'urgent'
    mode = 'question'
    modeDetail = firstApproval ? `Waiting on approval: ${firstApproval.toolName}` : 'Waiting on tool approval'
    blocking = firstApproval
      ? (firstApproval.detail
          ? `Approval requested for ${firstApproval.toolName}: ${summarizeSnippet(firstApproval.detail, 140)}`
          : `Approval requested for ${firstApproval.toolName}`)
      : 'Waiting on tool approval'
    done = prevCompleted
      ? summarizeSnippet(prevCompleted.finalResponse || prevCompleted.response || prevCompleted.prompt)
      : (lastTurn?.prompt ? `Started: ${summarizeSnippet(lastTurn.prompt, 120)}` : 'Session active')
    next = lastTurn?.prompt
      ? summarizeSnippet(lastTurn.prompt, 140)
      : 'Continue after approval'
  }
  else if (session.state === 'awaiting-input' || session.pendingInputs.length > 0) {
    const firstInput = session.pendingInputs[0]
    const firstQuestion = firstInput?.questions[0]?.question
    lane = 'urgent'
    mode = 'question'
    modeDetail = 'Waiting on your answer'
    blocking = firstQuestion ? summarizeSnippet(firstQuestion, 180) : 'Buddy asked a question and is waiting on your reply'
    done = prevCompleted
      ? summarizeSnippet(prevCompleted.finalResponse || prevCompleted.response || prevCompleted.prompt)
      : (lastTurn?.prompt ? `Started: ${summarizeSnippet(lastTurn.prompt, 120)}` : 'Session active')
    next = 'Resume once question is answered'
  }
  else if (session.state === 'failed' || lastTurn?.status === 'failed') {
    lane = 'urgent'
    mode = 'question'
    modeDetail = 'Turn failed - needs attention'
    blocking = summarizeSnippet(session.lastError || 'Last turn failed and needs inspection or retry', 180)
    done = prevCompleted
      ? summarizeSnippet(prevCompleted.finalResponse || prevCompleted.response || prevCompleted.prompt)
      : 'Attempted latest turn'
    next = lastTurn?.prompt ? `Retry or inspect: ${summarizeSnippet(lastTurn.prompt, 120)}` : 'Inspect error and retry'
  }
  else if (session.state === 'running' && (cliTool || runningSubagent)) {
    lane = 'cli'
    mode = 'cli'
    if (cliTool) {
      modeDetail = cliTool.detail
        ? `${cliTool.name}: ${summarizeSnippet(cliTool.detail, 70)}`
        : `Running ${cliTool.name}`
    }
    else {
      modeDetail = runningSubagent?.title
        ? `Sub-buddy: ${summarizeSnippet(runningSubagent.title, 70)}`
        : 'Running background sub-buddy'
    }
    done = prevCompleted
      ? summarizeSnippet(prevCompleted.finalResponse || prevCompleted.response || prevCompleted.prompt)
      : (lastTurn?.response ? summarizeSnippet(lastTurn.response) : 'Started current turn')
    next = lastTurn?.prompt ? summarizeSnippet(lastTurn.prompt, 140) : 'Waiting for command to finish'
  }
  else if (session.state === 'running') {
    lane = 'active'
    mode = 'coding'
    modeDetail = editTool
      ? (editTool.detail ? `Editing ${summarizeSnippet(editTool.detail, 70)}` : `Running ${editTool.name}`)
      : (lastTurn?.response ? 'Streaming response' : 'Thinking and editing')
    done = prevCompleted
      ? summarizeSnippet(prevCompleted.finalResponse || prevCompleted.response || prevCompleted.prompt)
      : (lastTurn?.toolCalls.length
          ? `Ran ${lastTurn.toolCalls.length} tool ${lastTurn.toolCalls.length === 1 ? 'call' : 'calls'}`
          : 'Turn in progress')
    next = lastTurn?.prompt ? summarizeSnippet(lastTurn.prompt, 140) : 'Writing code'
  }
  else {
    lane = 'done'
    mode = 'done'
    modeDetail = session.state === 'stopped'
      ? 'Stopped - ready to resume'
      : (session.turns.length > 0 ? 'Turn complete - idle' : 'Ready for first prompt')
    done = lastTurn
      ? summarizeSnippet(lastTurn.finalResponse || lastTurn.response || `Finished: ${lastTurn.prompt}`)
      : 'New Buddy thread ready'
    next = session.followUps.entries.length > 0
      ? `Queued: ${summarizeSnippet(session.followUps.entries[0]?.text, 120)}`
      : 'Waiting for next prompt'
  }

  const updatedAt = session.lastActivityAt ?? now
  const startedAt = session.lastActivityAt ?? now

  return {
    id: nativeBuddyId(session.id),
    source: 'native',
    sessionId: session.id,
    threadHref: `/s/${session.id}${lastTurn ? `#turn-${lastTurn.id}` : ''}`,
    workspaceId: session.workspaceId,
    profileId: workspace?.profileId,
    lane,
    homeLane: 'active',
    mode,
    modeDetail,
    app,
    title,
    dir,
    ...(branch ? { branch } : {}),
    model,
    origin: 'self',
    originLabel: 'Buddy Thread',
    done,
    next,
    blocking,
    suggestion: lane === 'done' ? suggestion : null,
    commitsToday: gitInfo?.commitsToday ?? 0,
    authorOk: gitInfo?.authorOk ?? true,
    authorIssues: gitInfo?.authorIssues ?? [],
    startedAt,
    updatedAt,
  }
}

interface ExternalRow {
  id: string
  app: string
  title: string
  dir: string
  branch: string | null
  model: string
  origin: string
  origin_label: string
  lane: string
  home_lane: string
  mode: string
  mode_detail: string
  done: string
  next: string
  blocking: string | null
  commits_today: number
  author_ok: number
  author_issues_json: string
  started_at: number
  updated_at: number
}

interface SuggestionRow {
  buddy_id: string
  summary: string
  prompt: string
  author: string
  updated_at: number
}

interface NoteRow {
  id: string
  ts: number
  level: string
  author: string
  title: string
  body: string
  buddy_id: string | null
  app: string | null
}

interface RuleRow {
  id: string
  category: string
  text: string
  created_at: number
  updated_at: number
}

interface EventRow {
  id: string
  ts: number
  lane: string
  mode: string
  source: string
  app: string
  model: string
  summary: string
}

interface WorkdayRow {
  date: string
  headline: string
  overview: string | null
  items_json: string
  author: string
  updated_at: number
}

export interface BuddiesBoardStoreOptions {
  inspectGit?: (dir: string, now: Date) => GitWorkspaceInspection
  syncGitHubCommits?: () => Promise<GitHubCommitsSnapshot | null>
  githubPollIntervalMs?: number
}

export class BuddiesBoardStore {
  private readonly inspectGitFn: (dir: string, now: Date) => GitWorkspaceInspection
  private readonly syncGitHubFn: () => Promise<GitHubCommitsSnapshot | null>
  private readonly gitCache = new Map<string, { inspectedAt: number, info: GitWorkspaceInspection }>()

  constructor(private readonly db: Database, options: BuddiesBoardStoreOptions = {}) {
    this.inspectGitFn = options.inspectGit ?? ((dir, now) => inspectBuddyGitWorkspace(dir, now))
    this.syncGitHubFn = options.syncGitHubCommits ?? (() => fetchBuddyGitHubCommitsToday())
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_buddies_external (
        id TEXT PRIMARY KEY,
        app TEXT NOT NULL,
        title TEXT NOT NULL,
        dir TEXT NOT NULL,
        branch TEXT,
        model TEXT NOT NULL,
        origin TEXT NOT NULL,
        origin_label TEXT NOT NULL,
        lane TEXT NOT NULL,
        home_lane TEXT NOT NULL,
        mode TEXT NOT NULL,
        mode_detail TEXT NOT NULL,
        done TEXT NOT NULL,
        next TEXT NOT NULL,
        blocking TEXT,
        commits_today INTEGER NOT NULL DEFAULT 0,
        author_ok INTEGER NOT NULL DEFAULT 1,
        author_issues_json TEXT NOT NULL DEFAULT '[]',
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS harness_buddies_suggestions (
        buddy_id TEXT PRIMARY KEY,
        summary TEXT NOT NULL,
        prompt TEXT NOT NULL,
        author TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS harness_buddies_notes (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        level TEXT NOT NULL,
        author TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        buddy_id TEXT,
        app TEXT
      );

      CREATE TABLE IF NOT EXISTS harness_buddies_rules (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS harness_buddies_workday (
        date TEXT PRIMARY KEY,
        headline TEXT NOT NULL,
        overview TEXT,
        items_json TEXT NOT NULL,
        author TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS harness_buddies_commits_ledger (
        date TEXT NOT NULL,
        repo_key TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        commits INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (date, repo_key)
      );

      CREATE TABLE IF NOT EXISTS harness_buddies_events (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        lane TEXT NOT NULL,
        mode TEXT NOT NULL,
        source TEXT NOT NULL,
        app TEXT NOT NULL,
        model TEXT NOT NULL,
        summary TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS harness_buddies_github_commits (
        date TEXT PRIMARY KEY,
        login TEXT NOT NULL,
        total_commits INTEGER NOT NULL DEFAULT 0,
        by_repo_json TEXT NOT NULL DEFAULT '{}',
        by_repo_full_name_json TEXT NOT NULL DEFAULT '{}',
        fetched_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS harness_buddies_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
    this.ensureRulesSeeded()
  }

  private getGitInspection(dir: string, now: number): GitWorkspaceInspection | undefined {
    const clean = dir.trim()
    if (!clean) return undefined
    const cached = this.gitCache.get(clean)
    if (cached && now - cached.inspectedAt < GIT_INSPECT_TTL_MS)
      return cached.info
    const info = this.inspectGitFn(clean, new Date(now))
    this.gitCache.set(clean, { inspectedAt: now, info })
    return info
  }

  clearGitCache(): void {
    this.gitCache.clear()
  }

  private ensureRulesSeeded(now = Date.now()): void {
    const seeded = this.db.query<{ value: string }, [string]>(
      'SELECT value FROM harness_buddies_meta WHERE key = ?',
    ).get('rules_seeded')
    if (seeded) return

    const insertRule = this.db.query(`
      INSERT OR IGNORE INTO harness_buddies_rules (id, category, text, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `)
    for (let i = 0; i < DEFAULT_STANDING_RULES.length; i += 1) {
      const rule = DEFAULT_STANDING_RULES[i]!
      insertRule.run(rule.id, rule.category, rule.text, now + i, now + i)
    }
    this.db.query(`
      INSERT OR REPLACE INTO harness_buddies_meta (key, value) VALUES ('rules_seeded', '1')
    `).run()
  }

  listRules(): StandingRule[] {
    const rows = this.db.query<RuleRow, []>(
      'SELECT id, category, text, created_at, updated_at FROM harness_buddies_rules ORDER BY created_at ASC, id ASC',
    ).all()
    return rows.map(row => ({
      id: row.id,
      category: normalizeRuleCategory(row.category),
      text: row.text,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

  addRule(input: CreateStandingRulePayload, now = Date.now()): StandingRule {
    const text = input.text.trim()
    if (!text) throw new Error('Rule text is required.')
    const category = normalizeRuleCategory(input.category)
    const id = makeId('rule', now)
    this.db.query(`
      INSERT INTO harness_buddies_rules (id, category, text, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, category, text, now, now)
    return { id, category, text, createdAt: now, updatedAt: now }
  }

  updateRule(id: string, input: UpdateStandingRulePayload, now = Date.now()): StandingRule | null {
    const targetId = id.trim()
    if (!targetId) return null
    const existing = this.db.query<RuleRow, [string]>(
      'SELECT id, category, text, created_at, updated_at FROM harness_buddies_rules WHERE id = ?',
    ).get(targetId)
    if (!existing) return null

    const nextText = input.text !== undefined ? input.text.trim() : existing.text
    if (!nextText) throw new Error('Rule text cannot be empty.')
    const nextCategory = input.category !== undefined
      ? normalizeRuleCategory(input.category)
      : normalizeRuleCategory(existing.category)

    this.db.query(`
      UPDATE harness_buddies_rules
      SET category = ?, text = ?, updated_at = ?
      WHERE id = ?
    `).run(nextCategory, nextText, now, targetId)

    return {
      id: existing.id,
      category: nextCategory,
      text: nextText,
      createdAt: existing.created_at,
      updatedAt: now,
    }
  }

  removeRule(id: string): boolean {
    const targetId = id.trim()
    if (!targetId) return false
    const result = this.db.query('DELETE FROM harness_buddies_rules WHERE id = ?').run(targetId)
    return result.changes > 0
  }

  appendEvent(event: Omit<BuddyEvent, 'id'> & { id?: string }): BuddyEvent {
    const full: BuddyEvent = {
      id: event.id ?? makeId('evt', event.ts),
      ts: event.ts,
      lane: event.lane,
      mode: event.mode,
      source: event.source,
      app: event.app,
      model: event.model,
      summary: event.summary,
    }
    this.db.query(`
      INSERT OR REPLACE INTO harness_buddies_events (id, ts, lane, mode, source, app, model, summary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(full.id, full.ts, full.lane, full.mode, full.source, full.app, full.model, full.summary)

    this.db.query(`
      DELETE FROM harness_buddies_events
      WHERE id NOT IN (
        SELECT id FROM harness_buddies_events ORDER BY ts DESC, rowid DESC LIMIT ?
      )
    `).run(MAX_EVENTS)
    return full
  }

  listEvents(limit = MAX_EVENTS): BuddyEvent[] {
    const rows = this.db.query<EventRow, [number]>(
      'SELECT id, ts, lane, mode, source, app, model, summary FROM harness_buddies_events ORDER BY ts DESC, rowid DESC LIMIT ?',
    ).all(limit)
    return rows.map(row => ({
      id: row.id,
      ts: row.ts,
      lane: (['urgent', 'active', 'cli', 'done'].includes(row.lane) ? row.lane : 'active') as BuddyFocusLane,
      mode: (['coding', 'cli', 'question', 'done'].includes(row.mode) ? row.mode : 'coding') as BuddyWorkMode,
      source: row.source === 'native' ? 'native' : 'external',
      app: row.app,
      model: row.model,
      summary: row.summary,
    }))
  }

  recordRepoCommitsToday(repoKey: string, repoName: string, commitsToday: number, now = Date.now()): void {
    const safeCount = Number.isFinite(commitsToday) && commitsToday > 0 ? Math.floor(commitsToday) : 0
    if (!repoKey || safeCount <= 0) return
    const today = localDateKey(now)
    const cleanName = repoName.trim() || basename(repoKey.replace(/\/+$/u, '')) || repoKey
    const existing = this.db.query<{ commits: number }, [string, string]>(
      'SELECT commits FROM harness_buddies_commits_ledger WHERE date = ? AND repo_key = ?',
    ).get(today, repoKey)
    const nextCount = Math.max(existing?.commits ?? 0, safeCount)
    this.db.query(`
      INSERT INTO harness_buddies_commits_ledger (date, repo_key, repo_name, commits, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(date, repo_key) DO UPDATE SET
        repo_name = excluded.repo_name,
        commits = MAX(harness_buddies_commits_ledger.commits, excluded.commits),
        updated_at = excluded.updated_at
    `).run(today, repoKey, cleanName, nextCount, now)
  }

  readDailyCommitsLedger(now = Date.now()): Map<string, { repoName: string, commits: number }> {
    const today = localDateKey(now)
    const rows = this.db.query<{ repo_key: string, repo_name: string, commits: number }, [string]>(
      'SELECT repo_key, repo_name, commits FROM harness_buddies_commits_ledger WHERE date = ?',
    ).all(today)
    const map = new Map<string, { repoName: string, commits: number }>()
    for (const row of rows) {
      if (row.commits > 0)
        map.set(row.repo_key, { repoName: row.repo_name, commits: row.commits })
    }
    return map
  }

  saveGitHubCommitsSnapshot(snapshot: GitHubCommitsSnapshot): void {
    this.db.query(`
      INSERT INTO harness_buddies_github_commits (
        date, login, total_commits, by_repo_json, by_repo_full_name_json, fetched_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET
        login = excluded.login,
        total_commits = excluded.total_commits,
        by_repo_json = excluded.by_repo_json,
        by_repo_full_name_json = excluded.by_repo_full_name_json,
        fetched_at = excluded.fetched_at
    `).run(
      snapshot.date,
      snapshot.login,
      Math.max(0, Math.floor(snapshot.totalCommits)),
      JSON.stringify(snapshot.byRepo),
      JSON.stringify(snapshot.byRepoFullName ?? {}),
      snapshot.fetchedAt,
    )
  }

  readGitHubCommitsSnapshot(now = Date.now()): GitHubCommitsSnapshot | null {
    const today = localDateKey(now)
    const row = this.db.query<{
      date: string
      login: string
      total_commits: number
      by_repo_json: string
      by_repo_full_name_json: string
      fetched_at: number
    }, [string]>(
      'SELECT date, login, total_commits, by_repo_json, by_repo_full_name_json, fetched_at FROM harness_buddies_github_commits WHERE date = ?',
    ).get(today)
    if (!row) return null
    try {
      const byRepo = JSON.parse(row.by_repo_json) as Record<string, number>
      const byRepoFullName = JSON.parse(row.by_repo_full_name_json) as Record<string, string>
      return {
        date: row.date,
        login: row.login,
        totalCommits: Math.max(0, Math.floor(row.total_commits)),
        byRepo: byRepo && typeof byRepo === 'object' ? byRepo : {},
        ...(byRepoFullName && typeof byRepoFullName === 'object' && Object.keys(byRepoFullName).length > 0
          ? { byRepoFullName }
          : {}),
        fetchedAt: row.fetched_at,
      }
    }
    catch {
      return null
    }
  }

  async syncGitHubCommitsToday(): Promise<GitHubCommitsSnapshot | null> {
    try {
      const snapshot = await this.syncGitHubFn()
      if (!snapshot) return null
      this.saveGitHubCommitsSnapshot(snapshot)
      return snapshot
    }
    catch {
      return null
    }
  }

  listNotes(): OverseerNote[] {
    const rows = this.db.query<NoteRow, [number]>(
      'SELECT id, ts, level, author, title, body, buddy_id, app FROM harness_buddies_notes ORDER BY ts DESC, rowid DESC LIMIT ?',
    ).all(MAX_OVERSEER_NOTES)
    return rows.map(row => ({
      id: row.id,
      ts: row.ts,
      level: OVERSEER_LEVELS.has(row.level as OverseerLevel) ? (row.level as OverseerLevel) : 'info',
      author: row.author,
      title: row.title,
      body: row.body,
      ...(row.buddy_id ? { buddyId: row.buddy_id } : {}),
      ...(row.app ? { app: row.app } : {}),
    }))
  }

  addNote(input: OverseerNotePayload, now = Date.now()): OverseerNote {
    const title = input.title.trim()
    const body = input.body.trim()
    if (!title) throw new Error('Overseer note title is required.')
    if (!body) throw new Error('Overseer note body is required.')

    const level: OverseerLevel = input.level && OVERSEER_LEVELS.has(input.level) ? input.level : 'info'
    const author = input.author?.trim() || 'Overseer'
    const buddyId = (input.buddyId ?? input.runId)?.trim() || ''
    const app = input.app?.trim() || ''
    const note: OverseerNote = {
      id: makeId('note', now),
      ts: now,
      level,
      author,
      title,
      body,
      ...(buddyId ? { buddyId } : {}),
      ...(app ? { app } : {}),
    }

    if (input.replace)
      this.db.query('DELETE FROM harness_buddies_notes').run()

    this.db.query(`
      INSERT INTO harness_buddies_notes (id, ts, level, author, title, body, buddy_id, app)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(note.id, note.ts, note.level, note.author, note.title, note.body, buddyId || null, app || null)

    this.db.query(`
      DELETE FROM harness_buddies_notes
      WHERE id NOT IN (
        SELECT id FROM harness_buddies_notes ORDER BY ts DESC, rowid DESC LIMIT ?
      )
    `).run(MAX_OVERSEER_NOTES)

    return note
  }

  removeNote(id: string): OverseerNote | null {
    const targetId = id.trim()
    if (!targetId) return null
    const existing = this.listNotes().find(note => note.id === targetId) ?? null
    if (!existing) return null
    this.db.query('DELETE FROM harness_buddies_notes WHERE id = ?').run(targetId)
    return existing
  }

  clearNotes(level?: OverseerLevel): number {
    if (level && OVERSEER_LEVELS.has(level)) {
      const result = this.db.query('DELETE FROM harness_buddies_notes WHERE level = ?').run(level)
      return result.changes
    }
    const result = this.db.query('DELETE FROM harness_buddies_notes').run()
    return result.changes
  }

  private dismissResolvedUrgentNotes(
    resolved: { id: string, app: string },
    wasUrgent: boolean,
    remainingUrgent: ReadonlyArray<{ id: string, app: string }>,
  ): number {
    const notes = this.listNotes()
    if (!notes.some(n => n.level === 'urgent')) return 0

    const resolvedAppLower = resolved.app.trim().toLowerCase()
    const otherUrgentSameApp = remainingUrgent.some(
      other => other.id !== resolved.id && other.app.trim().toLowerCase() === resolvedAppLower,
    )
    const activeOthers = remainingUrgent.filter(other => other.id !== resolved.id)

    let removedCount = 0
    for (const note of notes) {
      if (note.level !== 'urgent') continue
      let shouldRemove = false
      if (note.buddyId) {
        shouldRemove = note.buddyId === resolved.id
      }
      else if (note.app) {
        shouldRemove = note.app.trim().toLowerCase() === resolvedAppLower && !otherUrgentSameApp
      }
      else if (wasUrgent) {
        if (activeOthers.length === 0) {
          shouldRemove = true
        }
        else {
          const haystack = `${note.title}\n${note.body}`
          if (
            mentionsAppName(haystack, resolved.app)
            && !activeOthers.some(other => mentionsAppName(haystack, other.app))
          ) {
            shouldRemove = true
          }
        }
      }

      if (shouldRemove) {
        this.db.query('DELETE FROM harness_buddies_notes WHERE id = ?').run(note.id)
        removedCount += 1
      }
    }
    return removedCount
  }

  private listSuggestionMap(): Map<string, BuddySuggestion> {
    const rows = this.db.query<SuggestionRow, []>(
      'SELECT buddy_id, summary, prompt, author, updated_at FROM harness_buddies_suggestions',
    ).all()
    const map = new Map<string, BuddySuggestion>()
    for (const row of rows) {
      map.set(row.buddy_id, {
        summary: row.summary,
        prompt: row.prompt,
        author: row.author,
        updatedAt: row.updated_at,
      })
    }
    return map
  }

  getSuggestion(buddyId: string): BuddySuggestion | null {
    const row = this.db.query<SuggestionRow, [string]>(
      'SELECT buddy_id, summary, prompt, author, updated_at FROM harness_buddies_suggestions WHERE buddy_id = ?',
    ).get(buddyId.trim())
    if (!row) return null
    return {
      summary: row.summary,
      prompt: row.prompt,
      author: row.author,
      updatedAt: row.updated_at,
    }
  }

  attachSuggestion(
    state: HarnessState | null,
    payload: BuddySuggestionPayload,
    now = Date.now(),
  ): { buddy: BuddyCard, suggestion: BuddySuggestion, event: BuddyEvent } | null {
    const summary = payload.summary.trim()
    const prompt = payload.prompt.trim()
    if (!summary) throw new Error('Suggestion summary is required.')
    if (!prompt) throw new Error('Suggestion prompt is required.')

    const board = this.buildBoardState(state, { now })
    let target: BuddyCard | null = null

    const explicitId = (payload.buddyId ?? payload.runId)?.trim()
    if (explicitId) {
      target = board.buddies.find(b => b.id === explicitId) ?? null
    }
    else if (typeof payload.sessionId === 'number' && Number.isSafeInteger(payload.sessionId) && payload.sessionId > 0) {
      target = board.buddies.find(b => b.id === nativeBuddyId(payload.sessionId!)) ?? null
    }
    else if (payload.app?.trim()) {
      const wanted = payload.app.trim().toLowerCase()
      const matches = board.buddies.filter(b => b.app.toLowerCase() === wanted || b.title.toLowerCase() === wanted)
      target = matches.find(b => b.lane === 'done') ?? matches[0] ?? null
    }

    if (!target) return null

    const author = payload.author?.trim() || 'Overseer'
    const suggestion: BuddySuggestion = {
      summary,
      prompt,
      author,
      updatedAt: now,
    }

    this.db.query(`
      INSERT INTO harness_buddies_suggestions (buddy_id, summary, prompt, author, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(buddy_id) DO UPDATE SET
        summary = excluded.summary,
        prompt = excluded.prompt,
        author = excluded.author,
        updated_at = excluded.updated_at
    `).run(target.id, suggestion.summary, suggestion.prompt, suggestion.author, suggestion.updatedAt)

    const event = this.appendEvent({
      ts: now,
      lane: target.lane,
      mode: target.mode,
      source: target.source,
      app: target.app,
      model: author,
      summary: `AI suggestion queued for ${target.title}: ${summary}`,
    })

    return {
      buddy: { ...target, suggestion },
      suggestion,
      event,
    }
  }

  clearSuggestion(buddyId: string): boolean {
    const clean = buddyId.trim()
    if (!clean) return false
    const result = this.db.query('DELETE FROM harness_buddies_suggestions WHERE buddy_id = ?').run(clean)
    return result.changes > 0
  }

  private readExternalRow(id: string): ExternalRow | null {
    return this.db.query<ExternalRow, [string]>(
      'SELECT * FROM harness_buddies_external WHERE id = ?',
    ).get(id) ?? null
  }

  private listExternalCards(suggestions: ReadonlyMap<string, BuddySuggestion>): BuddyCard[] {
    const rows = this.db.query<ExternalRow, []>(
      'SELECT * FROM harness_buddies_external ORDER BY updated_at DESC',
    ).all()
    return rows.map((row) => {
      const lane = (['urgent', 'active', 'cli', 'done'].includes(row.lane) ? row.lane : 'active') as BuddyFocusLane
      const mode = (['coding', 'cli', 'question', 'done'].includes(row.mode) ? row.mode : 'coding') as BuddyWorkMode
      const homeLane = HOME_LANES.has(row.home_lane as BuddyHomeLane) ? (row.home_lane as BuddyHomeLane) : 'active'
      return {
        id: row.id,
        source: 'external',
        lane,
        homeLane,
        mode,
        modeDetail: row.mode_detail,
        app: row.app,
        title: row.title,
        dir: row.dir,
        ...(row.branch ? { branch: row.branch } : {}),
        model: row.model,
        origin: row.origin === 'self' ? 'self' : 'chris',
        originLabel: row.origin_label,
        done: row.done,
        next: row.next,
        blocking: row.blocking,
        suggestion: lane === 'done' ? (suggestions.get(row.id) ?? null) : null,
        commitsToday: row.commits_today,
        authorOk: row.author_ok !== 0,
        authorIssues: parseJsonArray<string>(row.author_issues_json),
        startedAt: row.started_at,
        updatedAt: row.updated_at,
      }
    })
  }

  reportExternal(
    payload: ExternalBuddyReportPayload,
    state: HarnessState | null = null,
    now = Date.now(),
  ): { buddy: BuddyCard, event: BuddyEvent } {
    const rawDir = payload.dir?.trim() || ''
    const gitInfo = rawDir ? this.getGitInspection(rawDir, now) : undefined
    const dir = rawDir ? shortenHomePath(rawDir) : (gitInfo?.dir || '')
    const inferredApp = gitInfo?.app || (rawDir ? basename(rawDir.replace(/\/+$/u, '')) : '') || 'workspace'
    const app = payload.app?.trim() || inferredApp
    const model = payload.model?.trim() || 'External Buddy'

    const explicitId = (payload.buddyId ?? payload.runId ?? payload.id)?.trim()
    const id = explicitId ? sanitizeSlug(explicitId) : computeExternalBuddyId(app, dir || app, model)
    const existing = this.readExternalRow(id)

    const nextDir = dir || existing?.dir || app
    const nextApp = payload.app?.trim() || existing?.app || app
    const nextTitle = payload.title?.trim() || existing?.title || nextApp

    const rawLane = (payload.lane ?? '').trim().toLowerCase()
    const rawMode = (payload.mode ?? '').trim().toLowerCase()
    const homeLane: BuddyHomeLane = HOME_LANES.has(rawLane as BuddyHomeLane)
      ? (rawLane as BuddyHomeLane)
      : (existing && HOME_LANES.has(existing.home_lane as BuddyHomeLane) ? (existing.home_lane as BuddyHomeLane) : 'active')

    const incomingBlocking = normalizeBlocking(payload.blocking)
    const rawDetail = (payload.modeDetail ?? payload.detail)?.trim()

    let lane: BuddyFocusLane
    let mode: BuddyWorkMode
    let blocking: string | null
    let modeDetail: string

    if (rawMode === 'question' || rawLane === 'urgent') {
      lane = 'urgent'
      mode = 'question'
      blocking = incomingBlocking || existing?.blocking || 'Waiting on your reply'
      modeDetail = rawDetail || 'Waiting on your reply'
    }
    else if ((rawMode === 'done' || rawLane === 'done') && !looksLikeRunningTask(rawDetail, payload.next)) {
      lane = 'done'
      mode = 'done'
      blocking = incomingBlocking
      modeDetail = rawDetail || 'Turn done - idle'
    }
    else if (rawMode === 'done' || rawLane === 'done' || rawMode === 'cli' || rawLane === 'cli') {
      lane = 'cli'
      mode = 'cli'
      blocking = incomingBlocking
      modeDetail = rawDetail || 'Running background command'
    }
    else {
      lane = 'active'
      mode = 'coding'
      blocking = incomingBlocking
      modeDetail = rawDetail || 'Working in editor'
    }

    const origin: BuddyOrigin = payload.origin === 'self'
      ? 'self'
      : (payload.origin === 'chris' ? 'chris' : (existing?.origin === 'self' ? 'self' : 'chris'))
    const originLabel = payload.originLabel?.trim()
      || (existing && (!payload.origin || payload.origin === existing.origin) ? existing.origin_label : '')
      || (origin === 'self' ? 'Self' : 'Chris')

    const dirChanged = Boolean(existing && dir && existing.dir !== nextDir)
    if (dirChanged && existing && existing.commits_today > 0)
      this.recordRepoCommitsToday(existing.dir || existing.app, existing.app, existing.commits_today, now)

    const commitsToday = typeof payload.commitsToday === 'number' && Number.isFinite(payload.commitsToday)
      ? Math.max(0, Math.floor(payload.commitsToday))
      : (gitInfo?.isRepo ? gitInfo.commitsToday : (dirChanged ? 0 : (existing?.commits_today ?? 0)))

    const authorOk = typeof payload.authorOk === 'boolean'
      ? payload.authorOk
      : (gitInfo?.isRepo ? gitInfo.authorOk : (existing ? existing.author_ok !== 0 : true))

    const authorIssues = Array.isArray(payload.authorIssues)
      ? payload.authorIssues.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : (gitInfo?.isRepo ? gitInfo.authorIssues : (existing ? parseJsonArray<string>(existing.author_issues_json) : []))

    const branch = payload.branch?.trim() || gitInfo?.branch || (dirChanged ? undefined : (existing?.branch ?? undefined))
    const done = payload.done?.trim() || existing?.done || 'Session started'
    const next = payload.next?.trim() || existing?.next || (lane === 'done' ? 'Waiting for next prompt' : 'In progress')
    const startedAt = existing?.started_at ?? now

    // Preserve suggestion while staying done; auto-clear the moment the buddy resumes active/cli/urgent work
    if (lane !== 'done')
      this.clearSuggestion(id)

    this.db.query(`
      INSERT INTO harness_buddies_external (
        id, app, title, dir, branch, model, origin, origin_label,
        lane, home_lane, mode, mode_detail, done, next, blocking,
        commits_today, author_ok, author_issues_json, started_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        app = excluded.app,
        title = excluded.title,
        dir = excluded.dir,
        branch = excluded.branch,
        model = excluded.model,
        origin = excluded.origin,
        origin_label = excluded.origin_label,
        lane = excluded.lane,
        home_lane = excluded.home_lane,
        mode = excluded.mode,
        mode_detail = excluded.mode_detail,
        done = excluded.done,
        next = excluded.next,
        blocking = excluded.blocking,
        commits_today = excluded.commits_today,
        author_ok = excluded.author_ok,
        author_issues_json = excluded.author_issues_json,
        updated_at = excluded.updated_at
    `).run(
      id, nextApp, nextTitle, nextDir, branch ?? null, model, origin, originLabel,
      lane, homeLane, mode, modeDetail, done, next, blocking,
      commitsToday, authorOk ? 1 : 0, JSON.stringify(authorIssues), startedAt, now,
    )

    this.recordRepoCommitsToday(nextDir || nextApp, nextApp, commitsToday, now)

    const wasUrgent = Boolean(existing && (existing.lane === 'urgent' || existing.mode === 'question'))
    if (lane !== 'urgent' && (wasUrgent || mode === 'coding' || mode === 'cli')) {
      const currentUrgent = this.buildBoardState(state, { now }).buddies
        .filter(b => b.lane === 'urgent')
        .map(b => ({ id: b.id, app: b.app }))
      this.dismissResolvedUrgentNotes({ id, app: nextApp }, wasUrgent, currentUrgent)
    }

    let summary: string
    if (lane === 'urgent') summary = `Needs reply: ${blocking}`
    else if (lane === 'done') summary = `Turn done: ${done}`
    else if (wasUrgent) summary = `Resumed ${mode}: ${modeDetail}`
    else if (existing && existing.mode !== mode) summary = `Switched to ${mode.toUpperCase()} (${modeDetail})`
    else summary = `${modeDetail}: ${next}`

    const event = this.appendEvent({
      ts: now,
      lane,
      mode,
      source: 'external',
      app: nextApp,
      model,
      summary,
    })

    const buddy: BuddyCard = {
      id,
      source: 'external',
      lane,
      homeLane,
      mode,
      modeDetail,
      app: nextApp,
      title: nextTitle,
      dir: nextDir,
      ...(branch ? { branch } : {}),
      model,
      origin,
      originLabel,
      done,
      next,
      blocking,
      suggestion: lane === 'done' ? this.getSuggestion(id) : null,
      commitsToday,
      authorOk,
      authorIssues,
      startedAt,
      updatedAt: now,
    }

    return { buddy, event }
  }

  leaveExternal(
    payload: ExternalBuddyLeavePayload,
    state: HarnessState | null = null,
    now = Date.now(),
  ): { removed: BuddyCard | null, event: BuddyEvent | null } {
    const explicitId = (payload.buddyId ?? payload.runId ?? payload.id)?.trim()
    const normalizedDir = payload.dir?.trim() ? shortenHomePath(payload.dir.trim()) : undefined
    const normalizedApp = payload.app?.trim()
    const normalizedModel = payload.model?.trim()

    const suggestions = this.listSuggestionMap()
    const external = this.listExternalCards(suggestions)
    let target: BuddyCard | null = null

    if (explicitId) {
      const slug = sanitizeSlug(explicitId)
      target = external.find(b => b.id === explicitId || b.id === slug) ?? null
    }
    else {
      if (normalizedApp && normalizedDir && normalizedModel) {
        const computed = computeExternalBuddyId(normalizedApp, normalizedDir, normalizedModel)
        target = external.find(b => b.id === computed) ?? null
      }
      if (!target && normalizedDir) {
        const matches = external.filter(b => b.dir === normalizedDir)
        target = (normalizedModel
          ? matches.find(b => b.model.toLowerCase() === normalizedModel.toLowerCase())
          : undefined) ?? matches[0] ?? null
      }
      if (!target && normalizedApp) {
        const matches = external.filter(b => b.app.toLowerCase() === normalizedApp.toLowerCase())
        target = (normalizedModel
          ? matches.find(b => b.model.toLowerCase() === normalizedModel.toLowerCase())
          : undefined) ?? matches[0] ?? null
      }
    }

    const repoKey = target?.dir || target?.app || normalizedDir || normalizedApp || ''
    const repoName = target?.app || normalizedApp || basename(repoKey.replace(/\/+$/u, '')) || repoKey
    const commitsToPreserve = Math.max(
      target?.commitsToday ?? 0,
      typeof payload.commitsToday === 'number' && Number.isFinite(payload.commitsToday) ? Math.floor(payload.commitsToday) : 0,
    )
    if (repoKey && commitsToPreserve > 0)
      this.recordRepoCommitsToday(repoKey, repoName, commitsToPreserve, now)

    if (!target)
      return { removed: null, event: null }

    this.db.query('DELETE FROM harness_buddies_external WHERE id = ?').run(target.id)
    this.clearSuggestion(target.id)

    const remainingUrgent = this.buildBoardState(state, { now }).buddies
      .filter(b => b.lane === 'urgent')
      .map(b => ({ id: b.id, app: b.app }))
    this.dismissResolvedUrgentNotes(
      { id: target.id, app: target.app },
      target.lane === 'urgent',
      remainingUrgent,
    )

    const event = this.appendEvent({
      ts: now,
      lane: 'done',
      mode: 'done',
      source: 'external',
      app: target.app,
      model: target.model,
      summary: commitsToPreserve > 0
        ? `Left Buddies Board (${commitsToPreserve} commit${commitsToPreserve === 1 ? '' : 's'} preserved)`
        : 'Left Buddies Board',
    })

    return { removed: target, event }
  }

  readWorkdayProgress(now = Date.now()): WorkdayProgress | null {
    const today = localDateKey(now)
    const row = this.db.query<WorkdayRow, [string]>(
      'SELECT date, headline, overview, items_json, author, updated_at FROM harness_buddies_workday WHERE date = ?',
    ).get(today)
    if (!row) return null
    const rawItems = parseJsonArray<WorkdayProgressItem>(row.items_json)
    const items = rawItems
      .filter(item => Boolean(item && typeof item.summary === 'string' && item.summary.trim()))
      .slice(0, MAX_WORKDAY_ITEMS)
      .map((item, idx) => ({
        id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `wd-${idx + 1}`,
        app: typeof item.app === 'string' && item.app.trim() ? item.app.trim() : 'Buddy Fleet',
        summary: item.summary.trim(),
        status: normalizeWorkdayStatus(item.status),
        ...(typeof item.detail === 'string' && item.detail.trim() ? { detail: item.detail.trim() } : {}),
        ...(Array.isArray(item.buddies) && item.buddies.length > 0
          ? { buddies: item.buddies.filter(b => typeof b === 'string' && b.trim()).map(b => b.trim()) }
          : {}),
      }))
    if (items.length === 0) return null
    return {
      date: today,
      headline: row.headline,
      ...(row.overview ? { overview: row.overview } : {}),
      items,
      author: row.author,
      updatedAt: row.updated_at,
    }
  }

  saveWorkdayProgress(input: WorkdayProgressPayload, now = Date.now()): WorkdayProgress {
    if (!Array.isArray(input.items) || input.items.length === 0)
      throw new Error('At least one workday item is required.')

    const today = localDateKey(now)
    const existing = input.append ? this.readWorkdayProgress(now) : null
    const incoming: WorkdayProgressItem[] = []

    for (let i = 0; i < input.items.length; i += 1) {
      const raw = input.items[i]
      if (!raw || typeof raw.summary !== 'string' || !raw.summary.trim()) continue
      const app = typeof raw.app === 'string' && raw.app.trim() ? raw.app.trim() : 'Buddy Fleet'
      const summary = raw.summary.trim()
      const status = normalizeWorkdayStatus(raw.status)
      const detail = typeof raw.detail === 'string' ? raw.detail.trim() : ''
      const buddies = Array.isArray(raw.buddies)
        ? raw.buddies.filter(b => typeof b === 'string' && b.trim()).map(b => b.trim())
        : []
      incoming.push({
        id: raw.id?.trim() || makeId(`wd${i + 1}`, now),
        app,
        summary,
        status,
        ...(detail ? { detail } : {}),
        ...(buddies.length > 0 ? { buddies } : {}),
      })
    }

    if (incoming.length === 0)
      throw new Error('At least one non-empty workday item is required.')

    const items = existing
      ? [...existing.items, ...incoming].slice(0, MAX_WORKDAY_ITEMS)
      : incoming.slice(0, MAX_WORKDAY_ITEMS)

    const headline = input.headline?.trim() || existing?.headline || `Workday progress (${today})`
    const overview = input.overview?.trim() ?? existing?.overview
    const author = input.author?.trim() || existing?.author || 'Overseer'

    this.db.query(`
      INSERT INTO harness_buddies_workday (date, headline, overview, items_json, author, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET
        headline = excluded.headline,
        overview = excluded.overview,
        items_json = excluded.items_json,
        author = excluded.author,
        updated_at = excluded.updated_at
    `).run(today, headline, overview ?? null, JSON.stringify(items), author, now)

    this.appendEvent({
      ts: now,
      lane: 'done',
      mode: 'done',
      source: 'native',
      app: 'Buddy',
      model: author,
      summary: `Workday progress updated (${items.length} item${items.length === 1 ? '' : 's'}): ${headline}`,
    })

    return {
      date: today,
      headline,
      ...(overview ? { overview } : {}),
      items,
      author,
      updatedAt: now,
    }
  }

  clearWorkdayProgress(now = Date.now()): boolean {
    const today = localDateKey(now)
    const result = this.db.query('DELETE FROM harness_buddies_workday WHERE date = ?').run(today)
    return result.changes > 0
  }

  /**
   * Observe live Buddy engine events: auto-clear suggestions on turn start,
   * auto-clear urgent Overseer notes on recovery, record milestone activity,
   * and report whether the Buddies Board should broadcast a fresh snapshot.
   */
  observeEngineEvents(state: HarnessState, events: ReadonlyArray<HarnessEvent>, now = Date.now()): boolean {
    if (!events.length) return false
    let changed = false

    for (const event of events) {
      const payload = event.payload
      const session = event.sessionId > 0 ? state.sessions.get(event.sessionId) : undefined
      const buddyId = event.sessionId > 0 ? nativeBuddyId(event.sessionId) : ''
      const workspace = session ? state.workspaces.get(session.workspaceId) : undefined
      const app = workspace?.scratch ? 'Scratch' : basename((session?.worktreePath || workspace?.path || '').replace(/\/+$/u, '')) || 'Buddy'
      const model = session ? (providerNames[session.driverKind] ?? session.driverKind) : 'Buddy'

      switch (payload.type) {
        case 'turn.started': {
          changed = true
          if (buddyId) this.clearSuggestion(buddyId)
          if (session && session.state !== 'awaiting-approval' && session.state !== 'awaiting-input' && session.state !== 'failed') {
            const remainingUrgent = this.buildBoardState(state, { now }).buddies
              .filter(b => b.lane === 'urgent')
              .map(b => ({ id: b.id, app: b.app }))
            this.dismissResolvedUrgentNotes({ id: buddyId, app }, true, remainingUrgent)
          }
          this.appendEvent({
            ts: event.at || now,
            lane: 'active',
            mode: 'coding',
            source: 'native',
            app,
            model,
            summary: `Turn started: ${summarizeSnippet(payload.text, 110)}`,
          })
          break
        }

        case 'approval.requested': {
          changed = true
          this.appendEvent({
            ts: event.at || now,
            lane: 'urgent',
            mode: 'question',
            source: 'native',
            app,
            model,
            summary: `Approval requested for ${payload.toolName}`,
          })
          break
        }

        case 'input.requested': {
          changed = true
          const firstQuestion = payload.questions[0]?.question
          this.appendEvent({
            ts: event.at || now,
            lane: 'urgent',
            mode: 'question',
            source: 'native',
            app,
            model,
            summary: firstQuestion ? `Needs reply: ${summarizeSnippet(firstQuestion, 110)}` : 'Buddy asked a question',
          })
          break
        }

        case 'approval.resolved':
        case 'input.resolved': {
          changed = true
          if (session && session.pendingApprovals.length === 0 && session.pendingInputs.length === 0) {
            const remainingUrgent = this.buildBoardState(state, { now }).buddies
              .filter(b => b.lane === 'urgent')
              .map(b => ({ id: b.id, app: b.app }))
            this.dismissResolvedUrgentNotes({ id: buddyId, app }, true, remainingUrgent)
          }
          this.appendEvent({
            ts: event.at || now,
            lane: 'active',
            mode: 'coding',
            source: 'native',
            app,
            model,
            summary: payload.type === 'approval.resolved' ? 'Tool approval resolved - resumed' : 'Question answered - resumed',
          })
          break
        }

        case 'tool.call.began':
        case 'tool.call.ended': {
          changed = true
          break
        }

        case 'turn.completed': {
          changed = true
          this.appendEvent({
            ts: event.at || now,
            lane: 'done',
            mode: 'done',
            source: 'native',
            app,
            model,
            summary: `Turn complete in ${threadDisplayTitle(session?.navigation?.title, session?.turns[0]?.prompt)}`,
          })
          break
        }

        case 'turn.interrupted': {
          changed = true
          this.appendEvent({
            ts: event.at || now,
            lane: 'done',
            mode: 'done',
            source: 'native',
            app,
            model,
            summary: 'Turn interrupted - idle',
          })
          break
        }

        case 'turn.failed':
        case 'session.failed': {
          changed = true
          this.appendEvent({
            ts: event.at || now,
            lane: 'urgent',
            mode: 'question',
            source: 'native',
            app,
            model,
            summary: 'Turn failed - needs inspection',
          })
          break
        }

        case 'session.created':
        case 'session.stopped':
        case 'session.navigation-changed':
        case 'subagent.updated':
        case 'profile.deleted': {
          changed = true
          break
        }

        default:
          break
      }
    }

    return changed
  }

  buildBoardState(
    state: HarnessState | null,
    options: { profileId?: number | null, now?: number } = {},
  ): BuddiesBoardState {
    const now = options.now ?? Date.now()
    const profileId = options.profileId && options.profileId > 0 ? options.profileId : null
    const suggestions = this.listSuggestionMap()
    const todayKey = localDateKey(now)

    const nativeCards: BuddyCard[] = []
    if (state) {
      for (const session of state.sessions.values()) {
        const workspace = state.workspaces.get(session.workspaceId)
        if (profileId !== null && workspace?.profileId !== profileId) continue
        const inspectDir = session.worktreePath || session.importedCheckoutPath || workspace?.path || ''
        const gitInfo = inspectDir && !workspace?.scratch ? this.getGitInspection(inspectDir, now) : undefined
        const card = deriveNativeBuddyCard(state, session, {
          now,
          suggestion: suggestions.get(nativeBuddyId(session.id)) ?? null,
          gitInfo,
        })
        if (card) nativeCards.push(card)
      }
    }

    const externalCards = this.listExternalCards(suggestions).map((card) => {
      if (localDateKey(card.updatedAt) !== todayKey)
        return { ...card, commitsToday: 0 }
      return card
    })

    const githubSnapshot = this.readGitHubCommitsSnapshot(now)

    const buddies = [...nativeCards, ...externalCards].map((buddy) => {
      if (!githubSnapshot) return buddy
      const ghCount = githubSnapshot.byRepo[buddy.app.trim().toLowerCase()] ?? 0
      if (ghCount > buddy.commitsToday)
        return { ...buddy, commitsToday: ghCount }
      return buddy
    })

    // Float buddies with an Overseer suggestion to the top within the same lane
    buddies.sort((a, b) => {
      if (a.lane === b.lane) {
        const aHas = a.suggestion ? 1 : 0
        const bHas = b.suggestion ? 1 : 0
        if (aHas !== bHas) return bHas - aHas
      }
      return b.updatedAt - a.updatedAt
    })

    const commitsByKey = new Map<string, { repoName: string, commits: number }>()
    for (const [key, entry] of this.readDailyCommitsLedger(now).entries())
      commitsByKey.set(key, { ...entry })

    let urgent = 0
    let active = 0
    let cli = 0
    let done = 0
    let suggestionsReady = 0
    let authorWarnings = 0

    for (const buddy of buddies) {
      if (buddy.lane === 'urgent') urgent += 1
      else if (buddy.lane === 'cli') cli += 1
      else if (buddy.lane === 'done') done += 1
      else active += 1

      if (buddy.suggestion) suggestionsReady += 1
      if (!buddy.authorOk) authorWarnings += 1

      if (buddy.commitsToday > 0) {
        const repoKey = buddy.dir || buddy.app
        const prev = commitsByKey.get(repoKey)
        if (!prev || buddy.commitsToday > prev.commits) {
          commitsByKey.set(repoKey, { repoName: buddy.app, commits: buddy.commitsToday })
          this.recordRepoCommitsToday(repoKey, buddy.app, buddy.commitsToday, now)
        }
      }
    }

    const commitsByRepo: RepoCommitBreakdown[] = []
    let commitsToday = 0
    let commitsSource: 'github' | 'local' = 'local'

    if (githubSnapshot) {
      commitsSource = 'github'
      for (const [repoKey, count] of Object.entries(githubSnapshot.byRepo)) {
        if (typeof count === 'number' && count > 0) {
          const fullName = githubSnapshot.byRepoFullName?.[repoKey]
          commitsByRepo.push({
            repo: repoKey,
            ...(fullName ? { fullName } : {}),
            commits: Math.floor(count),
          })
        }
      }
      commitsToday = githubSnapshot.totalCommits
    }
    else {
      const repoMerged = new Map<string, number>()
      for (const entry of commitsByKey.values()) {
        if (entry.commits <= 0) continue
        const key = entry.repoName.trim().toLowerCase()
        repoMerged.set(key, Math.max(repoMerged.get(key) ?? 0, entry.commits))
      }
      for (const [repo, commits] of repoMerged.entries())
        commitsByRepo.push({ repo, commits })
      commitsToday = commitsByRepo.reduce((sum, item) => sum + item.commits, 0)
    }

    commitsByRepo.sort((a, b) => (b.commits - a.commits) || a.repo.localeCompare(b.repo))

    return {
      buddies,
      events: this.listEvents(),
      overseerNotes: this.listNotes(),
      workday: this.readWorkdayProgress(now),
      commitsByRepo,
      rules: this.listRules(),
      totals: {
        total: buddies.length,
        nativeCount: nativeCards.length,
        externalCount: externalCards.length,
        urgent,
        active,
        cli,
        done,
        commitsToday,
        commitsSource,
        ...(githubSnapshot ? { githubLogin: githubSnapshot.login } : {}),
        suggestionsReady,
        authorWarnings,
      },
      serverTime: now,
    }
  }
}

interface SseClient {
  id: number
  profileId: number | null
  send: (chunk: Uint8Array) => void
  close: () => void
}

export class BuddiesSseHub {
  private readonly encoder = new TextEncoder()
  private readonly clients = new Map<number, SseClient>()
  private nextId = 1
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null

  /** `opened` runs each time somebody starts watching a board. */
  constructor(private readonly keepaliveMs = 25_000, private readonly opened: () => void = () => {}) {}

  clientCount(): number {
    return this.clients.size
  }

  private ensureKeepalive(): void {
    if (this.keepaliveTimer || this.keepaliveMs <= 0) return
    this.keepaliveTimer = setInterval(() => {
      if (this.clients.size === 0) {
        this.stopKeepalive()
        return
      }
      const ping = this.encoder.encode(': keepalive\n\n')
      for (const client of [...this.clients.values()]) {
        try {
          client.send(ping)
        }
        catch {
          this.removeClient(client.id)
        }
      }
    }, this.keepaliveMs)
    if (typeof this.keepaliveTimer === 'object' && 'unref' in this.keepaliveTimer)
      this.keepaliveTimer.unref()
  }

  private stopKeepalive(): void {
    if (!this.keepaliveTimer) return
    clearInterval(this.keepaliveTimer)
    this.keepaliveTimer = null
  }

  private removeClient(id: number): void {
    const client = this.clients.get(id)
    if (!client) return
    this.clients.delete(id)
    try {
      client.close()
    }
    catch {
      // Stream already closed
    }
    if (this.clients.size === 0)
      this.stopKeepalive()
  }

  createStreamResponse(
    initialState: BuddiesBoardState,
    profileId: number | null,
    signal?: AbortSignal,
  ): Response {
    const clientId = this.nextId++
    const hub = this
    let closed = false

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const client: SseClient = {
          id: clientId,
          profileId,
          send(chunk) {
            if (closed) return
            controller.enqueue(chunk)
          },
          close() {
            if (closed) return
            closed = true
            try {
              controller.close()
            }
            catch {
              // Already closed
            }
          },
        }
        hub.clients.set(clientId, client)
        hub.ensureKeepalive()

        const initialFrame = hub.encoder.encode(`retry: 1500\nevent: state\ndata: ${JSON.stringify(initialState)}\n\n`)
        client.send(initialFrame)

        if (signal) {
          if (signal.aborted)
            hub.removeClient(clientId)
          else
            signal.addEventListener('abort', () => hub.removeClient(clientId), { once: true })
        }
        if (!closed) hub.opened()
      },
      cancel() {
        closed = true
        hub.clients.delete(clientId)
        if (hub.clients.size === 0)
          hub.stopKeepalive()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'private, no-cache, no-transform',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  }

  broadcast(buildForProfile: (profileId: number | null) => BuddiesBoardState): void {
    if (this.clients.size === 0) return
    const cache = new Map<string, Uint8Array>()
    for (const client of [...this.clients.values()]) {
      const key = client.profileId === null ? 'all' : String(client.profileId)
      let payload = cache.get(key)
      if (!payload) {
        const state = buildForProfile(client.profileId)
        payload = this.encoder.encode(`event: state\ndata: ${JSON.stringify(state)}\n\n`)
        cache.set(key, payload)
      }
      try {
        client.send(payload)
      }
      catch {
        this.removeClient(client.id)
      }
    }
  }

  closeAll(): void {
    this.stopKeepalive()
    for (const id of [...this.clients.keys()])
      this.removeClient(id)
  }
}
