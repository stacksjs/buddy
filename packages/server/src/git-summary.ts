/**
 * Structured Git workspace diff summary, risk detector, and conventional
 * commit scope inference. Works identically under Home and Bun.
 */

import { spawnSync } from 'node:child_process'

export type DiffRiskKind =
  | 'lockfile'
  | 'migration'
  | 'env-or-secret'
  | 'workflow'
  | 'large-file'
  | 'binary-file'
  | 'config'

export interface DiffRisk {
  kind: DiffRiskKind
  severity: 'info' | 'warning'
  path: string
  message: string
}

export interface DiffFileStat {
  path: string
  insertions: number
  deletions: number
  binary: boolean
  staged: boolean
  unstaged: boolean
  untracked: boolean
  status: string
}

export interface ConventionalCommitHint {
  type: 'feat' | 'fix' | 'test' | 'docs' | 'ci' | 'chore' | 'refactor'
  scope: string | null
  prefix: string
}

export interface WorkspaceDiffSummary {
  workspacePath: string
  branch: string | null
  files: DiffFileStat[]
  totals: {
    filesChanged: number
    stagedFiles: number
    unstagedFiles: number
    untrackedFiles: number
    insertions: number
    deletions: number
  }
  topDirectories: Array<{ directory: string, files: number }>
  risks: DiffRisk[]
  commitHint: ConventionalCommitHint
}

export interface NumstatRow {
  path: string
  insertions: number
  deletions: number
  binary: boolean
}

export interface PorcelainEntry {
  path: string
  indexStatus: string
  workTreeStatus: string
}

/**
 * Normalize a git numstat rename path (`dir/{old => new}/file.ts` or
 * `old.ts => new.ts`) to its destination path.
 */
export function normalizeGitRenamePath(raw: string): string {
  const trimmed = raw.trim()
  const braceMatch = /^(.*)\{[^}]*=>\s*([^}]*)\}(.*)$/u.exec(trimmed)
  if (braceMatch) {
    return `${braceMatch[1]}${braceMatch[2]!.trim()}${braceMatch[3]}`.replace(/\/+/gu, '/')
  }
  const arrowIdx = trimmed.indexOf(' => ')
  if (arrowIdx >= 0) return trimmed.slice(arrowIdx + 4).trim()
  return trimmed
}

/** Parse `git diff --numstat` output into per-file counts. */
export function parseGitNumstat(output: string): NumstatRow[] {
  const rows: NumstatRow[] = []
  for (const line of output.split(/\r?\n/u)) {
    if (!line) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const addRaw = parts[0]!.trim()
    const delRaw = parts[1]!.trim()
    const path = normalizeGitRenamePath(parts.slice(2).join('\t'))
    if (!path) continue
    const binary = addRaw === '-' && delRaw === '-'
    const insertions = binary ? 0 : (Number.parseInt(addRaw, 10) || 0)
    const deletions = binary ? 0 : (Number.parseInt(delRaw, 10) || 0)
    rows.push({ path, insertions, deletions, binary })
  }
  return rows
}

/** Parse `git status --porcelain=v1 -z` output into status entries. */
export function parseGitStatusPorcelainZ(output: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = []
  const tokens = output.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token || token.length < 4) continue
    const indexStatus = token[0]!
    const workTreeStatus = token[1]!
    const path = token.slice(3)
    entries.push({ path, indexStatus, workTreeStatus })
    // Rename and copy records include an extra NUL-terminated original path.
    if (indexStatus === 'R' || indexStatus === 'C' || workTreeStatus === 'R' || workTreeStatus === 'C') {
      i++
    }
  }
  return entries
}

const LOCKFILE_RE = /(?:^|\/)(?:pantry\.lock|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum)$/u
const MIGRATION_RE = /(?:^|\/)(?:database\/migrations|migrations)\//u
const SECRET_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]*\.(?:pem|key|p12|pfx)|id_rsa|id_ed25519|credentials\.json)$/iu
const WORKFLOW_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/u
const CONFIG_RE = /(?:^|\/)(?:tsconfig(?:\.[^/]+)?\.json|package\.json|deps\.yml|bunfig\.toml|config\/[^/]+\.ts)$/u

/** Inspect changed files for common operational and review risks. */
export function detectDiffRisks(files: readonly DiffFileStat[]): DiffRisk[] {
  const risks: DiffRisk[] = []
  for (const file of files) {
    if (SECRET_RE.test(file.path) && !file.path.endsWith('.example') && !file.path.endsWith('.sample')) {
      risks.push({
        kind: 'env-or-secret',
        severity: 'warning',
        path: file.path,
        message: 'Sensitive environment or key file changed; verify no secrets are committed.',
      })
    }
    if (LOCKFILE_RE.test(file.path)) {
      risks.push({
        kind: 'lockfile',
        severity: 'info',
        path: file.path,
        message: 'Dependency lockfile modified; confirm package manager version parity.',
      })
    }
    if (MIGRATION_RE.test(file.path)) {
      risks.push({
        kind: 'migration',
        severity: 'warning',
        path: file.path,
        message: 'Database migration changed; verify reversibility and fresh migrate.',
      })
    }
    if (WORKFLOW_RE.test(file.path)) {
      risks.push({
        kind: 'workflow',
        severity: 'info',
        path: file.path,
        message: 'CI workflow modified; verify runner compatibility and permissions.',
      })
    }
    if (CONFIG_RE.test(file.path)) {
      risks.push({
        kind: 'config',
        severity: 'info',
        path: file.path,
        message: 'Project configuration modified.',
      })
    }
    if (file.binary) {
      risks.push({
        kind: 'binary-file',
        severity: 'info',
        path: file.path,
        message: 'Binary file changed; review size and provenance.',
      })
    }
    else if (file.insertions + file.deletions >= 500) {
      risks.push({
        kind: 'large-file',
        severity: 'warning',
        path: file.path,
        message: `Large diff (${file.insertions + file.deletions} lines changed); consider splitting commits.`,
      })
    }
  }
  return risks
}

function scopeFromPath(filePath: string): string | null {
  const parts = filePath.split('/').filter(Boolean)
  if (parts.length === 0) return null
  if (parts[0] === 'packages' && parts[1]) return parts[1]
  if (parts[0] === 'app' && parts[1]) return parts[1].toLowerCase()
  if (parts[0] === '.github') return 'ci'
  if (parts[0] === 'docs') return 'docs'
  if (parts[0] === 'scripts') return 'scripts'
  if (parts[0] === 'resources') return 'ui'
  if (parts[0] === 'tests') return 'tests'
  if (parts[0] === 'config') return 'config'
  return null
}

/** Infer a conventional commit type and optional scope from changed file paths. */
export function inferConventionalCommit(files: readonly DiffFileStat[]): ConventionalCommitHint {
  if (files.length === 0) {
    return { type: 'chore', scope: null, prefix: 'chore:' }
  }
  const allTests = files.every(f => /(?:^|\/)(?:test|tests)\//u.test(f.path) || /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(f.path))
  const allDocs = files.every(f => f.path.endsWith('.md') || f.path.startsWith('docs/'))
  const allCi = files.every(f => f.path.startsWith('.github/'))
  const allDeps = files.every(f => LOCKFILE_RE.test(f.path) || f.path === 'package.json' || f.path === 'deps.yml')

  let type: ConventionalCommitHint['type'] = 'feat'
  if (allTests) type = 'test'
  else if (allDocs) type = 'docs'
  else if (allCi) type = 'ci'
  else if (allDeps) type = 'chore'

  const scopeCounts = new Map<string, number>()
  for (const f of files) {
    const sc = allDeps ? 'deps' : scopeFromPath(f.path)
    if (!sc) continue
    scopeCounts.set(sc, (scopeCounts.get(sc) ?? 0) + 1)
  }
  let topScope: string | null = null
  let topCount = 0
  for (const [sc, count] of scopeCounts.entries()) {
    if (count > topCount) {
      topScope = sc
      topCount = count
    }
  }
  if (topScope === type) topScope = null
  const prefix = topScope ? `${type}(${topScope}):` : `${type}:`
  return { type, scope: topScope, prefix }
}

function runGit(workspacePath: string, args: string[]): { ok: boolean, stdout: string } {
  const res = spawnSync('git', args, {
    cwd: workspacePath,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  return {
    ok: res.status === 0,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
  }
}

/** Collect a structured diff and status summary for a Git workspace. */
export function summarizeWorkspaceDiff(workspacePath: string): WorkspaceDiffSummary {
  const branchRes = runGit(workspacePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const branch = branchRes.ok ? branchRes.stdout.trim() || null : null

  const statusRes = runGit(workspacePath, ['status', '--porcelain=v1', '-z'])
  const stagedNumstat = runGit(workspacePath, ['diff', '--cached', '--numstat'])
  const unstagedNumstat = runGit(workspacePath, ['diff', '--numstat'])

  const byPath = new Map<string, DiffFileStat>()
  const ensure = (path: string): DiffFileStat => {
    let entry = byPath.get(path)
    if (!entry) {
      entry = {
        path,
        insertions: 0,
        deletions: 0,
        binary: false,
        staged: false,
        unstaged: false,
        untracked: false,
        status: 'M',
      }
      byPath.set(path, entry)
    }
    return entry
  }

  for (const row of parseGitStatusPorcelainZ(statusRes.stdout)) {
    const entry = ensure(row.path)
    const isUntracked = row.indexStatus === '?' && row.workTreeStatus === '?'
    entry.untracked = isUntracked
    entry.staged = !isUntracked && row.indexStatus !== ' '
    entry.unstaged = !isUntracked && row.workTreeStatus !== ' '
    entry.status = isUntracked ? '??' : `${row.indexStatus}${row.workTreeStatus}`.trim() || 'M'
  }

  for (const row of parseGitNumstat(stagedNumstat.stdout)) {
    const entry = ensure(row.path)
    entry.staged = true
    entry.insertions += row.insertions
    entry.deletions += row.deletions
    if (row.binary) entry.binary = true
  }

  for (const row of parseGitNumstat(unstagedNumstat.stdout)) {
    const entry = ensure(row.path)
    entry.unstaged = true
    entry.insertions += row.insertions
    entry.deletions += row.deletions
    if (row.binary) entry.binary = true
  }

  const files = Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path))
  const dirCounts = new Map<string, number>()
  let stagedFiles = 0
  let unstagedFiles = 0
  let untrackedFiles = 0
  let insertions = 0
  let deletions = 0

  for (const f of files) {
    if (f.staged) stagedFiles++
    if (f.unstaged) unstagedFiles++
    if (f.untracked) untrackedFiles++
    insertions += f.insertions
    deletions += f.deletions
    const slash = f.path.indexOf('/')
    const dir = slash > 0 ? f.path.slice(0, slash) : '.'
    dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1)
  }

  const topDirectories = Array.from(dirCounts.entries())
    .map(([directory, count]) => ({ directory, files: count }))
    .sort((a, b) => b.files - a.files || a.directory.localeCompare(b.directory))
    .slice(0, 6)

  const risks = detectDiffRisks(files)
  const commitHint = inferConventionalCommit(files)

  return {
    workspacePath,
    branch,
    files,
    totals: {
      filesChanged: files.length,
      stagedFiles,
      unstagedFiles,
      untrackedFiles,
      insertions,
      deletions,
    },
    topDirectories,
    risks,
    commitHint,
  }
}

/** Render a concise human-readable summary for terminals and logs. */
export function formatWorkspaceDiffSummary(summary: WorkspaceDiffSummary): string {
  const { totals, branch, commitHint, risks } = summary
  const head = branch ? `${branch}: ` : ''
  if (totals.filesChanged === 0) {
    return `${head}working tree clean`
  }
  const parts = [
    `${head}${totals.filesChanged} file${totals.filesChanged === 1 ? '' : 's'} changed`,
    `+${totals.insertions}/-${totals.deletions}`,
    `(staged: ${totals.stagedFiles}, unstaged: ${totals.unstagedFiles}, untracked: ${totals.untrackedFiles})`,
    `suggested: ${commitHint.prefix}`,
  ]
  if (risks.length > 0) {
    parts.push(`risks: ${risks.length}`)
  }
  return parts.join(' ')
}
