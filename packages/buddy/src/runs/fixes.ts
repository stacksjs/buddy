import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { redact } from '../ai/redact'
import { githubPullRequestSource } from '../git/github-fetch'
import { plainText, replaceLines, type LineEdit } from '../review/apply'
import { renderProposedFix, type ProposedFix, type ReviewFixPreview } from '../review/preview'
import { normalizeRepositoryPath } from '../utils/file-changes'
import { command, commandEnvironment } from './command'

/** A local checkout of a GitHub repository. */
export interface Checkout {
  id: string
  name: string
  path: string
  /** `owner/name`, in lower case */
  repository: string
}

const shaPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
const repositoryPattern = /^[\w.-]+\/[\w.-]+$/

function validFix(fix: ProposedFix): boolean {
  if (!fix || typeof fix.path !== 'string' || !fix.path || /[\x00-\x1F\x7F\\]/.test(fix.path)) return false
  try {
    if (normalizeRepositoryPath(fix.path) !== fix.path || fix.path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) return false
  }
  catch { return false }
  return Number.isSafeInteger(fix.line) && fix.line > 0
    && typeof fix.original === 'string' && fix.original.length <= 8_000 && !/[\x00\r]/.test(fix.original)
    && typeof fix.replacement === 'string' && (fix.replacement === '' || !!fix.replacement.trim()) && fix.replacement.length <= 8_000
    && !/[\x00\r]/.test(fix.replacement) && !/^\s*```/.test(fix.replacement) && fix.original !== fix.replacement
    && ![fix.original, fix.replacement].some(text => /\[REDACTED[^\]]*\]/i.test(text) || redact(text) !== text)
}

/** Keep only patches that can be displayed and applied byte for byte. */
export function availableFixes(value: unknown): ReviewFixPreview | undefined {
  const preview = value as Partial<ReviewFixPreview> | null
  if (typeof preview?.headSha !== 'string' || !shaPattern.test(preview.headSha) || !Array.isArray(preview.fixes)) return undefined
  return { headSha: preview.headSha, fixes: preview.fixes.filter(validFix) }
}

/** The reviewed commit in the marker those builds printed ahead of the diffs. */
const savedCommitPattern = /<!-- buddy:review v1\n\{[^\n]*"reviewedSha":"([a-f0-9]+)"/

/** Earlier Buddy builds saved only the rendered single-hunk diffs in Runs. */
export function recoverReviewFixes(output: string, number?: number): ReviewFixPreview | undefined {
  const headSha = output.match(savedCommitPattern)?.[1]
  if (!headSha || !shaPattern.test(headSha) || !number) return undefined
  const heading = `\nFix preview for PR #${number} at ${headSha.slice(0, 12)}\n\n`
  const start = output.lastIndexOf(heading)
  if (start < 0) return undefined
  const content = output.slice(start + heading.length).split(/\n[^\n]*(?:Would post|Posted) \d+(?: static-analysis)? finding\(s\)\./, 1)[0].trim()
  if (!content) return undefined
  const fixes = content.split('\n\n').map((patch): ProposedFix | null => {
    const match = patch.match(/^--- a\/([^\n\t]+)\t?\n\+\+\+ b\/\1\t?\n@@ -(\d+),1 \+\2,(\d+) @@\n-([^\n]*)\n((?:\+[^\n]*(?:\n|$))+)$/)
    if (!match) return null
    const [, path, line, count, original, additions] = match
    const lines = additions.replace(/\n$/, '').split('\n')
    if (lines.length !== Number(count)) return null
    return { path, line: Number(line), original, replacement: lines.map(line => line.slice(1)).join('\n') }
  })
  if (fixes.some(fix => !fix)) return undefined
  return availableFixes({ headSha, fixes })
}

function gitEnvironment(): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(Object.entries(commandEnvironment()).filter(([name]) => !name.startsWith('GIT_'))),
    GIT_TERMINAL_PROMPT: '0',
  }
}

export function reviewGit(cwd: string, args: string[], options: { overrides?: string[], input?: string } = {}): ReturnType<typeof command> {
  return command(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', '-c', 'core.autocrlf=false', ...(options.overrides ?? []), ...args], { cwd, env: gitEnvironment(), timeout: 120_000, input: options.input })
}

/** What a fix does to the reviewed file, or null when the file does not have the code it replaces. */
export function fixEdit(content: string, fix: ProposedFix): LineEdit | null {
  const edit = replaceLines(content, fix.line, fix.replacement, fix.line + fix.original.split('\n').length - 1)
  return edit && plainText(edit.removed) === fix.original ? edit : null
}

/** Render a fix as a patch Git applies byte for byte, whatever line endings the file has. */
function exactPatch(fix: ProposedFix, { removed, added }: LineEdit): string {
  const header = renderProposedFix(fix).split('\n').slice(0, 3).join('\n')
  const lines = [...removed.map(text => `-${text}`), ...added.map(text => `+${text}`)]
  return `${header}\n${lines.map(text => text.endsWith('\n') ? text : `${text}\n\\ No newline at end of file\n`).join('')}`
}

/** Apply exactly one reviewed replacement in a new detached worktree. */
export async function applyReviewFix(checkout: Checkout, number: number, headSha: string, fix: ProposedFix, root: string): Promise<string> {
  if (!validFix(fix) || !shaPattern.test(headSha) || !repositoryPattern.test(checkout.repository) || !Number.isSafeInteger(number) || number < 1)
    throw new Error('The saved patch is invalid. Run the preview again.')

  const overrides: string[] = []
  const git = (args: string[], cwd = checkout.path, input?: string) => reviewGit(cwd, args, { overrides, input })
  if ((await git(['cat-file', '-t', headSha])).output.trim() !== 'commit') {
    const source = githubPullRequestSource(checkout.repository, number)
    const fetchPr = await git([...source.options, 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', source.url, source.ref])
    let hasCommit = fetchPr.code === 0 && (await git(['cat-file', '-t', headSha])).output.trim() === 'commit'
    if (!hasCommit) {
      const fetchSha = await git([...source.options, 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', source.url, headSha])
      hasCommit = fetchSha.code === 0 && (await git(['cat-file', '-t', headSha])).output.trim() === 'commit'
    }
    if (!hasCommit)
      throw new Error('Buddy could not fetch the reviewed commit. Verify GitHub access and try again.')
  }

  const [entry, blob, filters] = await Promise.all([
    git(['--literal-pathspecs', 'ls-tree', headSha, '--', fix.path]),
    git(['cat-file', 'blob', `${headSha}:${fix.path}`]),
    git(['config', '--name-only', '--get-regexp', '^filter\\.']),
  ])
  const edit = fixEdit(blob.output, fix)
  if (entry.code !== 0 || !/^100(?:644|755) blob /.test(entry.output) || blob.code !== 0 || !edit)
    throw new Error('The saved diff does not match the reviewed commit. Run the preview again.')

  // A checkout from a PR can select filters in .gitattributes. Keep the local
  // Git config from running a filter program during this preview operation.
  const filterNames = new Set(filters.output.split('\n').flatMap(key => key.match(/^filter\.(.+)\.(?:process|smudge|clean|required)$/)?.[1] ?? []))
  for (const name of filterNames)
    overrides.push('-c', `filter.${name}.process=`, '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.clean=`, '-c', `filter.${name}.required=false`)

  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = mkdtempSync(join(root, `${checkout.repository.split('/').join('-')}-pr-${number}-`))
  const created = await git(['worktree', 'add', '--detach', '--', path, headSha])
  if (created.code !== 0) {
    try { rmdirSync(path) } catch {}
    throw new Error(`Git could not create the fix worktree. ${created.error.trim()}`)
  }
  try {
    const result = await git(['apply', '--unidiff-zero', '--whitespace=nowarn', '-'], path, exactPatch(fix, edit))
    if (result.code !== 0) throw new Error(`Git could not apply the saved fix. ${result.error.trim()}`)
    return path
  }
  catch (failure) {
    const removed = await git(['worktree', 'remove', '--force', '--', path]).catch(() => ({ code: 1 }))
    if (removed.code !== 0) {
      try { rmSync(path, { recursive: true, force: true }) } catch {}
      await git(['worktree', 'prune']).catch(() => {})
    }
    throw failure
  }
}
