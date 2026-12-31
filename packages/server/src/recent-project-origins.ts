import { basename, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { repositoryGit } from './repository-commit'

export interface RecentProjectOrigin {
  key: string
  label: string
}

// Adapted from T3 Code's packages/shared/src/git.ts at 431da7f. See
// packages/drivers/T3CODE-LICENSE.md. Only the repository identity leaves the
// host. In particular, an unrecognized remote never becomes a display label.
function remoteRepository(remote: string): { host: string, path: string } | null {
  const scp = /^[a-z]:|^[a-z][\w+.-]*:\/\//iu.test(remote) ? null
    : /^(?:[\w.-]+@)?(\[[0-9a-f:.]+\]|[^@:/\\\s[\]]+):\/?([^?#]+)(?=[?#]|$)/iu.exec(remote)
  try {
    const address = /^(?:ssh|https?|git):\/\//iu.test(remote) ? remote
      : scp ? 'ssh://' + scp[1] + '/' + scp[2] : ''
    if (!address) return null
    const url = new URL(address)
    const parts = url.pathname.split('/').filter(Boolean)
    if (!url.hostname || parts.length < 2) return null
    const path = parts.map((part) => {
      try { return encodeURIComponent(decodeURIComponent(part).toLowerCase()).toLowerCase() }
      catch { return encodeURIComponent(part.toLowerCase()).toLowerCase() }
    }).join('/')
    return { host: url.hostname.toLowerCase(), path }
  }
  catch { return null }
}

function originIdentity(checkout: string, remote: string): RecentProjectOrigin | undefined {
  const parsed = remoteRepository(remote)
  if (!parsed) {
    let local
    try {
      if (remote.startsWith('file://')) local = fileURLToPath(remote)
      else if (isAbsolute(remote) || /^(?:\.{1,2})[\\/]/u.test(remote)) local = resolve(checkout, remote)
    }
    catch { return }
    if (!local) return
    return { key: 'local:' + new Bun.CryptoHasher('sha256').update(local).digest('hex'), label: basename(local) || 'Local repository' }
  }

  let { host, path } = parsed
  if (host === 'www.github.com') host = 'github.com'
  // Match the hosting service's clone spellings as in the pinned registry.
  const azure = (host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com')
    ? /^v3\/([^/]+)\/([^/]+)\/([^/]+)$/u.exec(path)
    : null
  if (azure) {
    if (host === 'ssh.dev.azure.com') {
      host = 'dev.azure.com'
      path = azure[1] + '/' + azure[2] + '/_git/' + azure[3]
    }
    else {
      host = azure[1] + '.visualstudio.com'
      path = azure[2] + '/_git/' + azure[3]
    }
  }
  if (!host.endsWith('.visualstudio.com') && host !== 'dev.azure.com' && !host.endsWith('.dev.azure.com'))
    path = path.replace(/\.git$/u, '')
  if (path.endsWith('/')) return
  if (host === 'ssh.bitbucket.org' || host === 'altssh.bitbucket.org') host = 'bitbucket.org'
  if (host === 'source.tanstack.com') path = path.replace(/^%40/u, '')
  const key = host + '/' + path
  return { key, label: host === 'github.com' ? path : key }
}

export async function recentProjectOrigin(checkout: string, timeout: number): Promise<RecentProjectOrigin | undefined> {
  const response = await repositoryGit(checkout, ['config', '--local', '--no-includes', '--null', '--get-all', 'remote.origin.url'], timeout).catch(() => null)
  const remotes = response?.stdout.split('\0').filter(Boolean)
  const origin = remotes?.[0]
  if (remotes?.length !== 1 || !origin || origin.length > 4096 || /[\r\n\t]/u.test(origin)) return
  return originIdentity(checkout, origin)
}
