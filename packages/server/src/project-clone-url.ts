import { linkedRepository } from './prompt-links'

const GITHUB_WEB_SECTIONS = new Set([
  'actions',
  'blob',
  'commit',
  'commits',
  'compare',
  'discussions',
  'graphs',
  'insights',
  'issues',
  'labels',
  'milestones',
  'network',
  'projects',
  'pull',
  'pulls',
  'pulse',
  'releases',
  'security',
  'settings',
  'tree',
  'wiki',
])

const BITBUCKET_WEB_SECTIONS = new Set([
  'admin',
  'branches',
  'commits',
  'downloads',
  'issues',
  'pipelines',
  'pull-requests',
  'src',
  'wiki',
])

function normalizeForgeWebPageUrl(url: URL): URL | null {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password) return null
  const host = url.hostname.toLowerCase()
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length < 3) return null

  const owner = segments[0] ?? ''
  const repoRaw = segments[1] ?? ''
  const section = (segments[2] ?? '').toLowerCase()
  const repo = repoRaw.replace(/\.git$/iu, '')
  if (!owner || !repo || repo === '.' || repo === '..') return null

  if ((host === 'github.com' || host === 'www.github.com') && GITHUB_WEB_SECTIONS.has(section)) {
    return new URL(`https://github.com/${owner}/${repo}.git`)
  }
  if ((host === 'bitbucket.org' || host === 'www.bitbucket.org') && BITBUCKET_WEB_SECTIONS.has(section)) {
    return new URL(`https://bitbucket.org/${owner}/${repo}.git`)
  }
  return null
}

export function cloneRemote(input: unknown): { remote: string, directory: string } {
  if (typeof input !== 'string' || input.length > 2048) throw new Error('Enter a Git repository URL.')
  const value = input.trim()
  if (!value || /[\s\x00-\x1F\x7F\\]/u.test(value)) throw new Error('Enter a Git repository URL.')
  const github = !value.includes('://') && linkedRepository(value)
  const scp = /^([a-zA-Z0-9][a-zA-Z0-9._-]*)@([a-zA-Z0-9][a-zA-Z0-9.-]*):([a-zA-Z0-9._~/-]+)$/u.exec(value)
  let remote = github ? 'https://github.com/' + github + '.git' : value
  let pathname = scp?.[3]
  if (!pathname) {
    let url: URL
    try { url = new URL(remote) }
    catch { throw new Error('Enter an HTTPS or SSH Git URL, or a GitHub owner/repository.') }
    const normalizedWeb = normalizeForgeWebPageUrl(url)
    if (normalizedWeb) {
      url = normalizedWeb
    }
    else if (!['https:', 'http:', 'ssh:'].includes(url.protocol) || !url.hostname || url.password || url.search || url.hash
      || (url.username && (url.protocol !== 'ssh:' || !/^[a-zA-Z0-9._-]+$/u.test(url.username)))) {
      throw new Error('Use a Git URL without embedded credentials or query parameters.')
    }
    pathname = url.pathname
    remote = url.href
  }
  const rawSegment = pathname.replace(/\/+$/u, '').split('/').at(-1)
  const directory = rawSegment ? rawSegment.replace(/\.git$/iu, '') : undefined
  if (!directory || !/^[\p{L}\p{N}._-]+$/u.test(directory) || directory === '.' || directory === '..')
    throw new Error('The URL needs a repository name.')
  return { remote, directory }
}
