import type { FileHandle } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, opendir, realpath, rename, rm, stat } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { terminalLinkUrl } from '@harness/ansi'
import { workspaceGitEnvironment } from './git-environment'
import { decodeText } from './legacy-text'
import { readRepositoryInput } from './repository-commit'
import { MAX_DOCUMENT_BYTES, renderWorkspaceDocument, rendersAsDocument } from './workspace-file-rendering'

const PREVIEW_BYTES = 256 * 1024
const PREVIEW_LINES = 5000
const DIRECTORY_PAGE = 200
const DIRECTORY_LIMIT = 25_000
const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' }

export type WorkspaceFileGitStatus = 'M' | 'A' | '?'

export interface WorkspaceFileGitDiff {
  status: 'clean' | 'modified' | 'added' | 'untracked'
  /** 1-based line numbers added relative to HEAD. */
  added: number[]
  /** 1-based line numbers modified relative to HEAD. */
  modified: number[]
  /** 1-based line numbers after which lines were deleted (0 means before line 1). */
  deleted: number[]
}

export interface WorkspaceFileEntry {
  path: string
  name: string
  kind: 'directory' | 'file'
  gitStatus?: WorkspaceFileGitStatus
}

export interface WorkspaceFilePreview {
  path: string
  size: number
  kind: 'text' | 'html' | 'pdf' | 'image' | 'binary'
  text?: string
  truncated?: boolean
  /** The file can also be shown as a formatted page. */
  rendered?: boolean
  /** Names these exact bytes. Present when the file can be edited here. */
  version?: string
  /** Line-level git diff gutter markers relative to HEAD, when inside a repository. */
  gitDiff?: WorkspaceFileGitDiff
}

export interface WorkspaceTerminalTarget {
  path: string
  kind: 'directory' | 'file'
  line: number
  column: number
}

export async function resolveWorkspaceEntry(root: string, path: string): Promise<string | null> {
  if (path.includes('\0') || isAbsolute(path) || path.split(/[\\/]/u).some(part => /^(?:\.{1,2}|\.git|\.hg|\.svn)$/iu.test(part))) return null
  try {
    const target = await realpath(join(root, path))
    const within = relative(root, target)
    if ((path && !within) || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)
      || within.split(sep).some(part => /^\.(?:git|hg|svn)$/iu.test(part))) return null
    return target
  }
  catch { return null }
}

function unavailable(status = 404): Response {
  return Response.json({ error: 'The workspace file or folder is unavailable.' }, { status, headers })
}

function terminalPosition(value: string | undefined): number {
  const position = Number(value)
  return Number.isSafeInteger(position) && position > 0 ? position : 0
}

function localTerminalFile(value: string): URL | null {
  if (!/^file:\/\//iu.test(value) || terminalLinkUrl(value) !== value) return null
  const url = new URL(value)
  if (url.hostname && url.hostname !== hostname().toLowerCase()) return null
  url.hostname = ''
  return url
}

function readTerminalTarget(value: string): { path: string, line: number, column: number } | null {
  if (!value || /[\u0000-\u001F\u007F]/u.test(value)) return null
  if (/^file:\/\//iu.test(value)) {
    const url = localTerminalFile(value)
    if (!url) return null
    const position = /^#L(\d+)(?:C(\d+))?$/u.exec(url.hash)
    try { return { path: fileURLToPath(url), line: terminalPosition(position?.[1]), column: terminalPosition(position?.[2]) } }
    catch { return null }
  }
  if (/^[A-Za-z][\w.+-]+:\/\//u.test(value)) return null
  const position = /^(.+?):(\d+)(?::(\d+))?$/u.exec(value)
  return { path: position?.[1] ?? value, line: terminalPosition(position?.[2]), column: terminalPosition(position?.[3]) }
}

function scopedRelative(root: string, absolute: string): string | null {
  const path = relative(root, absolute)
  return path === '..' || path.startsWith('..' + sep) || isAbsolute(path) ? null : path
}

async function resolveTerminalTarget(workspace: string, root: string, value: string, directory: string | null): Promise<WorkspaceTerminalTarget | null> {
  const target = readTerminalTarget(value)
  if (!target || (!isAbsolute(target.path) && win32.isAbsolute(target.path))) return null
  const fromHome = /^~[\\/]/u.test(target.path)
  let base = root
  if (directory !== null && !isAbsolute(target.path) && !fromHome) {
    const uri = localTerminalFile(directory)
    if (!uri || uri.hash) return null
    try {
      base = await realpath(fileURLToPath(uri))
      const scoped = scopedRelative(root, base)
      if (scoped === null || await resolveWorkspaceEntry(root, scoped) !== base || !(await stat(base)).isDirectory()) return null
    }
    catch { return null }
  }
  const absolute = fromHome ? resolve(homedir(), target.path.slice(2)) : resolve(base, target.path)
  let at = scopedRelative(root, absolute) ?? scopedRelative(resolve(workspace), absolute)
  if (at === null && isAbsolute(target.path)) {
    // The shell can report an absolute name through an alias such as macOS
    // /var. Only use its canonical name when it is inside the checkout.
    const canonical = await realpath(absolute).catch(() => null)
    if (canonical) at = scopedRelative(root, canonical)
  }
  if (at === null) return null
  const verified = await resolveWorkspaceEntry(root, at)
  const info = verified ? await stat(verified).catch(() => null) : null
  if (!info?.isFile() && !info?.isDirectory()) return null
  const path = at.split(sep).join('/')
  return info.isDirectory() ? { path, kind: 'directory', line: 0, column: 0 }
    : { path, kind: 'file', line: target.line, column: target.line ? target.column : 0 }
}

const GIT_TIMEOUT_MS = 1500
const GIT_OUTPUT_LIMIT = 512 * 1024

function runGit(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<{ ok: boolean, out: string }> {
  return new Promise((done) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('git', ['--no-optional-locks', '-c', 'diff.autoRefreshIndex=false', ...args], {
        cwd,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: workspaceGitEnvironment(),
      })
    }
    catch {
      done({ ok: false, out: '' })
      return
    }
    const chunks: Buffer[] = []
    let bytes = 0
    let finished = false
    const finish = (ok: boolean) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      done({ ok, out: Buffer.concat(chunks).toString('utf8') })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') }
      catch {}
      finish(false)
    }, timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      if (bytes >= GIT_OUTPUT_LIMIT) return
      const slice = bytes + chunk.length > GIT_OUTPUT_LIMIT ? chunk.subarray(0, GIT_OUTPUT_LIMIT - bytes) : chunk
      bytes += slice.length
      chunks.push(slice)
    })
    child.on('error', () => finish(false))
    child.on('close', code => finish(code === 0))
  })
}

/** Parse zero-context unified diff hunk headers into 1-based added, modified, and deleted gutter line numbers. */
export function parseGitDiffGutter(patch: string): { added: number[], modified: number[], deleted: number[] } {
  const added = new Set<number>()
  const modified = new Set<number>()
  const deleted = new Set<number>()
  const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu
  for (const match of patch.matchAll(hunk)) {
    const oldCount = match[2] === undefined ? 1 : Number(match[2])
    const newStart = Number(match[3])
    const newCount = match[4] === undefined ? 1 : Number(match[4])
    if (oldCount === 0 && newCount > 0) {
      const end = Math.min(PREVIEW_LINES, newStart + newCount - 1)
      for (let line = Math.max(1, newStart); line <= end; line++) added.add(line)
    }
    else if (oldCount > 0 && newCount === 0) {
      if (newStart <= PREVIEW_LINES) deleted.add(Math.max(0, newStart))
    }
    else if (oldCount > 0 && newCount > 0) {
      const changed = Math.min(oldCount, newCount)
      const changedEnd = Math.min(PREVIEW_LINES, newStart + changed - 1)
      for (let line = Math.max(1, newStart); line <= changedEnd; line++) modified.add(line)
      if (newCount > oldCount) {
        const addedEnd = Math.min(PREVIEW_LINES, newStart + newCount - 1)
        for (let line = Math.max(1, newStart + changed); line <= addedEnd; line++) added.add(line)
      }
      else if (oldCount > newCount) {
        const anchor = Math.min(PREVIEW_LINES, newStart + newCount - 1)
        if (anchor >= 0) deleted.add(anchor)
      }
    }
  }
  const sortAsc = (set: Set<number>) => Array.from(set).sort((a, b) => a - b)
  return { added: sortAsc(added), modified: sortAsc(modified), deleted: sortAsc(deleted) }
}

/** Read line-level git diff markers for a single workspace-confined file relative to HEAD. */
export async function readWorkspaceFileGitDiff(root: string, relativePath: string, lineCount: number): Promise<WorkspaceFileGitDiff | undefined> {
  if (!relativePath) return undefined
  const statusRes = await runGit(root, ['status', '--porcelain=v1', '-z', '--', relativePath])
  if (!statusRes.ok) return undefined
  const entries = statusRes.out.split('\0').filter(Boolean)
  const first = entries[0]
  if (!first) return { status: 'clean', added: [], modified: [], deleted: [] }
  const code = first.slice(0, 2)
  if (code === '??' || code[0] === 'A') {
    const count = Math.min(Math.max(0, lineCount), PREVIEW_LINES)
    const added = Array.from({ length: count }, (_, index) => index + 1)
    return { status: code === '??' ? 'untracked' : 'added', added, modified: [], deleted: [] }
  }
  let diffRes = await runGit(root, ['diff', '--no-color', '--no-ext-diff', '--unified=0', 'HEAD', '--', relativePath])
  if (!diffRes.ok) diffRes = await runGit(root, ['diff', '--no-color', '--no-ext-diff', '--unified=0', '--cached', '--', relativePath])
  if (!diffRes.ok) return undefined
  const parsed = parseGitDiffGutter(diffRes.out)
  const hasChanges = parsed.added.length > 0 || parsed.modified.length > 0 || parsed.deleted.length > 0
  return { status: hasChanges ? 'modified' : 'clean', ...parsed }
}

async function readWorkspaceGitStatuses(root: string): Promise<Map<string, WorkspaceFileGitStatus>> {
  const statuses = new Map<string, WorkspaceFileGitStatus>()
  const res = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], 1000)
  if (!res.ok || !res.out) return statuses
  const parts = res.out.split('\0')
  for (let index = 0; index < parts.length; index++) {
    const raw = parts[index]
    if (!raw || raw.length < 4) continue
    const code = raw.slice(0, 2)
    let filePath = raw.slice(3)
    // Renamed/copied records carry an extra NUL-separated original path next.
    if (code[0] === 'R' || code[0] === 'C') index++
    if (!filePath) continue
    filePath = filePath.replace(/\/+$/u, '')
    const badge: WorkspaceFileGitStatus = code === '??' ? '?' : code[0] === 'A' ? 'A' : 'M'
    statuses.set(filePath, badge)
    // Mark ancestor folders so modified files are visible when folders are collapsed.
    const segments = filePath.split('/')
    for (let depth = 1; depth < segments.length; depth++) {
      const folder = segments.slice(0, depth).join('/')
      if (!statuses.has(folder) || badge === 'M') statuses.set(folder, badge === 'M' ? 'M' : statuses.get(folder) ?? badge)
    }
  }
  return statuses
}

async function listFolder(workspace: string, root: string, path: string, params: URLSearchParams): Promise<Response> {
  const folder = await resolveWorkspaceEntry(root, path)
  const handle = folder ? await opendir(folder).catch(() => null) : null
  if (!handle) return unavailable()
  const gitStatusesPromise = readWorkspaceGitStatuses(root)
  const entries: WorkspaceFileEntry[] = []
  let inspected = 0
  for await (const entry of handle) {
    if (++inspected > DIRECTORY_LIMIT) break
    if (/^\.(?:git|hg|svn)$/iu.test(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue
    entries.push({ path: path ? `${path}/${entry.name}` : entry.name, name: entry.name, kind: entry.isDirectory() ? 'directory' : 'file' })
  }
  const gitStatuses = await gitStatusesPromise
  if (gitStatuses.size > 0) {
    for (const entry of entries) {
      const badge = gitStatuses.get(entry.path)
      if (badge) entry.gitStatus = badge
    }
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.kind === 'directory' ? -1 : 1))
  const offset = Math.max(0, Math.min(DIRECTORY_LIMIT, Number.parseInt(params.get('offset') ?? '0', 10) || 0))
  const next = offset + DIRECTORY_PAGE
  return Response.json({ root: workspace, entries: entries.slice(offset, next), next: next < entries.length ? next : null, truncated: inspected > DIRECTORY_LIMIT }, { headers })
}

function fileMedia(data: Buffer): string | null {
  if (data.subarray(0, 5).equals(Buffer.from('%PDF-'))) return 'application/pdf'
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF) return 'image/jpeg'
  if (/^GIF8[79]a/u.test(data.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

async function readFilePreview(file: FileHandle, path: string, size: number): Promise<{ media: string | null, preview: WorkspaceFilePreview }> {
  const data = Buffer.alloc(Math.min(size, PREVIEW_BYTES + 1))
  const { bytesRead } = await file.read(data, 0, data.length, 0)
  const media = fileMedia(data.subarray(0, bytesRead))
  if (media) return { media, preview: { path, size, kind: media === 'application/pdf' ? 'pdf' : 'image' } }
  const bytes = data.subarray(0, Math.min(bytesRead, PREVIEW_BYTES))
  try {
    if (bytes.includes(0)) throw new Error('Binary data')
    const decoded = decodeText(bytes, size > PREVIEW_BYTES)
    if (decoded === null) throw new Error('Binary data')
    const lines = decoded.split(/\r?\n/u)
    const truncated = size > PREVIEW_BYTES || lines.length > PREVIEW_LINES
    const html = ['.html', '.htm'].includes(extname(path).toLowerCase())
    const rendered = html ? !truncated : rendersAsDocument(path) && size <= MAX_DOCUMENT_BYTES
    const version = !truncated && editableText(bytes) ? versionOf(bytes) : undefined
    return { media: null, preview: { path, size, kind: html ? 'html' : 'text', text: lines.slice(0, PREVIEW_LINES).join('\n'), truncated,
      ...(rendered && { rendered }), ...(version && { version }) } }
  }
  catch {
    const rendered = rendersAsDocument(path) && size <= MAX_DOCUMENT_BYTES
    return { media: null, preview: { path, size, kind: 'binary', ...(rendered && { rendered }) } }
  }
}

const versionOf = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** The line ending every line uses, or null for a mixture that editing would rewrite. */
function lineEnding(text: string): '\n' | '\r\n' | null {
  const windows = text.split('\r\n').length - 1
  if (!windows) return '\n'
  return windows === text.split('\n').length - 1 ? '\r\n' : null
}

/** The exact text of a file that can be edited without changing what the user did not touch. */
function editableText(bytes: Uint8Array): { text: string, ending: string } | null {
  if (bytes.length > PREVIEW_BYTES || bytes.includes(0)) return null
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const ending = lineEnding(text)
    return ending && text.split('\n').length <= PREVIEW_LINES ? { text, ending } : null
  }
  catch { return null }
}

/** Replace a file's text if it still holds what the editor was opened with. */
export async function saveWorkspaceFile(workspace: string, url: URL, request: Request): Promise<Response> {
  const failure = (error: string, status: number, details = {}) => Response.json({ error, ...details }, { status, headers })
  const path = url.searchParams.get('path') ?? ''
  const root = await realpath(workspace).catch(() => null)
  const target = root && path && path.length <= 4096 ? await resolveWorkspaceEntry(root, path) : null
  if (!root || !target) return unavailable()
  // JSON can escape each character of the text into six.
  const input = await readRepositoryInput(request, PREVIEW_BYTES * 6 + 1024)
  if (typeof input?.text !== 'string' || typeof input.version !== 'string') return failure('Check the file and try again.', 400)
  const read = async () => {
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      return info.isFile() && info.size <= PREVIEW_BYTES ? { mode: info.mode, bytes: await file.readFile() } : null
    }
    finally { await file.close() }
  }
  const current = await read().catch(() => null)
  const original = current && editableText(current.bytes)
  if (!original) return failure('This file can no longer be edited here.', 409)
  const conflict = () => failure('This file changed since you opened it.', 409, { conflict: true })
  if (versionOf(current.bytes) !== input.version) return conflict()

  const mark = original.text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const next = Buffer.from(mark + input.text.replace(/\r\n?/gu, '\n').replaceAll('\n', original.ending))
  if (!editableText(next)) return failure('This is too long to save here. Open the file in an editor instead.', 413)
  // Write beside the file and swap, so nothing reads or keeps half a file.
  const pending = join(dirname(target), `.${basename(target)}.harness-${randomUUID()}`)
  try {
    const file = await open(pending, 'wx', current.mode & 0o777)
    try {
      await file.chmod(current.mode & 0o777)
      await file.writeFile(next)
      await file.sync()
    }
    finally { await file.close() }
    const latest = await read().catch(() => null)
    if (await resolveWorkspaceEntry(root, path) !== target || !latest || versionOf(latest.bytes) !== input.version) return conflict()
    await rename(pending, target)
  }
  catch { return failure('Could not save this file.', 503) }
  finally { await rm(pending, { force: true }) }
  const lineCount = next.toString('utf8').split('\n').length
  const gitDiff = await readWorkspaceFileGitDiff(root, path, lineCount).catch(() => undefined)
  return Response.json({ version: versionOf(next), size: next.length, ...(gitDiff && { gitDiff }) }, { headers })
}

/** Create a new text file strictly inside the workspace root, rejecting traversal and symlink escapes. */
export async function createWorkspaceFile(workspace: string, url: URL, request: Request): Promise<Response> {
  const failure = (error: string, status: number, details = {}) => Response.json({ error, ...details }, { status, headers })
  const rawPath = (url.searchParams.get('path') ?? '').trim()
  const root = await realpath(workspace).catch(() => null)
  if (!root || !rawPath || rawPath.length > 4096 || rawPath.includes('\0') || rawPath.includes('\\')
    || isAbsolute(rawPath) || rawPath.endsWith('/')) {
    return failure('Choose a valid relative file path inside the workspace.', 400)
  }
  const segments = rawPath.split('/')
  if (segments.some(part => !part || /^(?:\.{1,2}|\.git|\.hg|\.svn)$/iu.test(part))) {
    return failure('That path is not allowed inside the workspace.', 400)
  }
  const input = await readRepositoryInput(request, PREVIEW_BYTES * 6 + 1024)
  if (!input) return failure('Check the file and try again.', 400)
  const text = input.text ?? ''
  if (typeof text !== 'string') return failure('File contents must be text.', 400)
  const bytes = Buffer.from(text.replace(/\r\n?/gu, '\n'), 'utf8')
  if (!editableText(bytes)) return failure('File contents are too large or contain binary bytes.', 413)

  // Verify every existing parent directory stays inside root without following symlinks outside it.
  let current = root
  for (const dirName of segments.slice(0, -1)) {
    const nextDir = join(current, dirName)
    const info = await lstat(nextDir).catch(() => null)
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) return failure('Cannot create a file through a symlink or file path.', 400)
      const resolved = await realpath(nextDir).catch(() => null)
      const within = resolved ? relative(root, resolved) : '..'
      if (!resolved || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) return unavailable(404)
      current = resolved
    }
    else {
      await mkdir(nextDir, { recursive: false }).catch(() => null)
      const resolved = await realpath(nextDir).catch(() => null)
      const within = resolved ? relative(root, resolved) : '..'
      if (!resolved || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) return unavailable(404)
      current = resolved
    }
  }

  const target = join(current, segments[segments.length - 1]!)
  const withinTarget = relative(root, target)
  if (!withinTarget || withinTarget === '..' || withinTarget.startsWith(`..${sep}`) || isAbsolute(withinTarget)) return unavailable(404)

  const existing = await lstat(target).catch(() => null)
  if (existing) return failure('A file or folder already exists at that path.', 409, { exists: true })

  try {
    const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644)
    try {
      await file.writeFile(bytes)
      await file.sync()
    }
    finally { await file.close() }
  }
  catch (error: unknown) {
    if ((error as { code?: string })?.code === 'EEXIST') return failure('A file already exists at that path.', 409, { exists: true })
    return failure('Could not create this file.', 503)
  }
  const normalizedPath = segments.join('/')
  const gitDiff = await readWorkspaceFileGitDiff(root, normalizedPath, bytes.toString('utf8').split('\n').length).catch(() => undefined)
  return Response.json({ path: normalizedPath, version: versionOf(bytes), size: bytes.length, ...(gitDiff && { gitDiff }) }, { status: 201, headers })
}

const documentHeaders = {
  ...headers, 'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  'referrer-policy': 'no-referrer',
}

/** A page Buddy wrote. Its copy buttons need the app around them, and its links have nowhere to open. */
function documentResponse(html: string): Response {
  return new HTMLRewriter()
    .on('.transcript-code-bar, .transcript-table-actions', { element: (element) => { element.remove() } })
    .on('a', { element: (element) => { element.removeAttribute('href') } })
    .transform(new Response(html, { headers: documentHeaders }))
}

function htmlResponse(text: string): Response {
  const source = new Response(text, { headers: documentHeaders })
  return new HTMLRewriter()
    .on('script, iframe, object, embed, meta, base, link', { element: (element) => { element.remove() } })
    .on('a, area', { element: (element) => { element.removeAttribute('href'); element.removeAttribute('ping') } })
    .transform(source)
}

function mediaRange(range: string, size: number): { start: number, end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(range)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  return start < size && end >= start ? { start, end } : null
}

export async function respondWorkspaceFile(workspace: string, url: URL, request: Request): Promise<Response> {
  const path = url.searchParams.get('path') ?? ''
  const root = await realpath(workspace).catch(() => null)
  if (!root || path.length > 4096) return unavailable()
  if (url.pathname === '/workspace-files/terminal-target') {
    const target = await resolveTerminalTarget(workspace, root, path, url.searchParams.get('cwd'))
    return target ? Response.json(target, { headers }) : unavailable()
  }
  if (url.pathname === '/workspace-files/tree') return listFolder(workspace, root, path, url.searchParams)
  const target = path ? await resolveWorkspaceEntry(root, path) : null
  if (!target) return unavailable()
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
  if (!file) return unavailable()
  let streaming = false
  try {
    const info = await file.stat()
    // Confirm the open handle still corresponds to the scoped path after any rename.
    const current = await resolveWorkspaceEntry(root, path)
    const checked = current ? await stat(current).catch(() => null) : null
    if (!info.isFile() || !checked || checked.dev !== info.dev || checked.ino !== info.ino) return unavailable()
    const download = url.pathname === '/workspace-files/download'
    const { media, preview } = download ? { media: null, preview: null } : await readFilePreview(file, path, info.size)
    if (url.pathname === '/workspace-files/preview') {
      if (preview && (preview.kind === 'text' || preview.kind === 'html')) {
        const lineCount = preview.text === undefined ? 0 : preview.text.split('\n').length
        const gitDiff = await readWorkspaceFileGitDiff(root, path, lineCount).catch(() => undefined)
        if (gitDiff) preview.gitDiff = gitDiff
      }
      return Response.json(preview, { headers })
    }
    if (preview?.rendered) {
      if (preview.kind === 'html') return htmlResponse(preview.text ?? '')
      const bytes = await file.readFile()
      try { return documentResponse(renderWorkspaceDocument(path, bytes, decodeText(bytes))) }
      catch { return documentResponse('<!doctype html><meta charset="utf-8"><style>:root { color-scheme: light dark; background: Canvas; color: CanvasText; font: 14px system-ui; }</style><p>This file could not be opened. Download it to read it in another app.</p>') }
    }
    if (!download && !media) return unavailable(415)
    const name = basename(path)
    const fallbackFilename = name.replace(/[^\x20-\x7E]|["\\]/gu, '_')
    const filename = encodeURIComponent(name).replace(/['()*]/gu, char => '%' + char.charCodeAt(0).toString(16))
    const responseHeaders: Record<string, string> = {
      ...headers, 'content-type': media ?? 'application/octet-stream', 'accept-ranges': 'bytes',
      'content-disposition': `${download ? 'attachment' : 'inline'}; filename="${fallbackFilename}"; filename*=UTF-8''${filename}`,
      'content-security-policy': "frame-ancestors 'self'",
    }
    const requested = request.headers.get('range')
    const range = requested ? mediaRange(requested, info.size) : null
    if (requested && !range) return new Response(null, { status: 416, headers: { ...responseHeaders, 'content-range': `bytes */${info.size}` } })
    if (range) responseHeaders['content-range'] = `bytes ${range.start}-${range.end}/${info.size}`
    responseHeaders['content-length'] = String(range ? range.end - range.start + 1 : info.size)
    const stream = Readable.toWeb(file.createReadStream(range ?? undefined)) as unknown as ReadableStream<Uint8Array<ArrayBuffer>>
    streaming = true
    return new Response(stream, { status: range ? 206 : 200, headers: responseHeaders })
  }
  finally { if (!streaming) await file.close() }
}
