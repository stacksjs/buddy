import { execFile } from 'node:child_process'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { workspaceReturn } from './settings-location'

const catalogPath = '/settings/about/licenses'
/** Where a packaged app keeps the list of what it came with, from its root. */
export const packagedLicenses = 'packages/server/bundle/licenses.json'
const packageName = /^(?:@[a-z\d._-]+\/)?[a-z\d][a-z\d._-]*$/i
export const noticeFile = /^(?:licen[cs]es?|copying|notice)(?:[._-][\w.-]+)?$/i

interface PackageManifest {
  name?: string
  version?: string
  license?: string
  repository?: string | { url?: string }
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

interface LicenseEntry {
  id: string
  name: string
  version: string
  license: string
  source: string
  upstreamLicense?: string
  attribution: { name: string, licenseUrl: string } | null
  surfaces: Set<string>
  files: Map<string, string>
}

const nativeTools = {
  bun: {
    name: 'Bun', surface: 'Host runtime', repo: 'oven-sh/bun', tag: 'bun-v',
    // The bundled notice for each release whose LICENSE.md was compared with it.
    versions: { '1.3.14': 'bun.txt', '1.4.4': 'bun-1.4.4.txt' },
  },
  craft: {
    name: 'Craft', surface: 'Desktop launcher', repo: 'craft-native/craft', tag: 'v',
    versions: { '0.0.499': 'craft.txt', '0.0.553': 'craft.txt', '0.0.605': 'craft.txt', '0.0.614': 'craft.txt', '0.0.615': 'craft.txt', '0.0.616': 'craft.txt' },
  },
  den: {
    name: 'Den', surface: 'Optional workspace shell', repo: 'den-shell/den', tag: 'v',
    versions: { '0.2.3': 'den.txt', '0.2.4': 'den.txt' },
  },
} as const

type NativeTool = keyof typeof nativeTools
type NativeVersions = Partial<Record<NativeTool, string>>
const exactVersion = /^\d+\.\d+\.\d+$/u

function probeVersion(executable: string | null | undefined, pattern: RegExp): Promise<string | undefined> {
  if (!executable) return Promise.resolve(undefined)
  return new Promise(resolve => {
    execFile(executable, ['--version'], { timeout: 1500, maxBuffer: 8192, windowsHide: true }, (error, stdout) => {
      // Empty version means the expected executable was found but reported no
      // recognizable release. Its entry can still link to the upstream project.
      resolve(error ? '' : stdout.match(pattern)?.[1] ?? '')
    })
  })
}

export async function nativeLicenseVersions(craft: string | undefined, den: string | null): Promise<NativeVersions> {
  const [craftVersion, denVersion] = await Promise.all([
    probeVersion(craft, /^craft version (\d+\.\d+\.\d+)(?:\r?$|\s)/im),
    probeVersion(den, /^Den Shell v(\d+\.\d+\.\d+)(?:\r?$|\s)/im),
  ])
  return { bun: Bun.version, craft: craftVersion, den: denVersion }
}

function installedNativeNotices(root: string, versions: NativeVersions): LicenseEntry[] {
  const entries: LicenseEntry[] = []
  for (const tool of Object.keys(nativeTools) as NativeTool[]) {
    const installedVersion = versions[tool]
    if (installedVersion === undefined) continue
    const info = nativeTools[tool]
    const version = exactVersion.test(installedVersion) ? installedVersion : ''
    const notice = (info.versions as Record<string, string>)[version]
    const ref = notice ? info.tag + version : 'HEAD'
    const repo = 'https://github.com/' + info.repo
    entries.push({
      id: 'native:' + tool + (version ? '@' + version : ''),
      name: info.name,
      version,
      license: 'MIT',
      source: notice ? repo + '/tree/' + ref : repo,
      upstreamLicense: repo + '/blob/' + ref + '/LICENSE.md',
      attribution: null,
      surfaces: new Set([info.surface]),
      files: new Map(notice ? [['LICENSE.md', join(root, 'resources/licenses/native', notice)]] : []),
    })
  }
  return entries
}

async function readManifest(directory: string): Promise<PackageManifest | null> {
  try {
    return JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as PackageManifest
  }
  catch {
    return null
  }
}

function httpsUrl(value: unknown): string {
  if (typeof value !== 'string') return ''
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : ''
  }
  catch {
    return ''
  }
}

function repositoryUrl(repository: PackageManifest['repository']): string {
  const value = typeof repository === 'string' ? repository : repository?.url
  if (typeof value !== 'string') return ''
  const name = /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(value)?.[1]
  if (name && !name.split('/').some(part => part === '.' || part === '..'))
    return 'https://github.com/' + name.replace(/\.git$/, '')
  const source = httpsUrl(value.replace(/^git\+/, '').replace(/^git:\/\/github\.com\//, 'https://github.com/'))
  if (!source) return ''
  const url = new URL(source)
  url.pathname = url.pathname.replace(/\.git$/, '')
  url.search = ''
  url.hash = ''
  return url.href
}

async function iconAttribution(directory: string) {
  try {
    const info = JSON.parse(await readFile(join(directory, 'info.json'), 'utf8')) as {
      author?: { name?: string }
      license?: { url?: string }
    }
    const name = typeof info.author?.name === 'string' ? info.author.name : ''
    const licenseUrl = httpsUrl(info.license?.url)
    return name || licenseUrl ? { name, licenseUrl } : null
  }
  catch {
    return null
  }
}

async function installedPackage(from: string, name: string, resolutions: Map<string, Promise<string | null>>): Promise<string | null> {
  if (!packageName.test(name)) return null
  for (let directory = from; ; directory = dirname(directory)) {
    const path = join(directory, 'node_modules', name)
    let resolution = resolutions.get(path)
    if (!resolution) {
      resolution = realpath(path).catch(() => null)
      resolutions.set(path, resolution)
    }
    const installed = await resolution
    if (installed) return installed
    if (dirname(directory) === directory) return null
  }
}

/** The installed packages as text, for an app whose packages never change after it is built. */
export async function packLicenses(root: string): Promise<string> {
  const from = await realpath(root)
  return JSON.stringify((await installedLicenses(root)).map(entry => ({
    ...entry,
    surfaces: [...entry.surfaces],
    files: [...entry.files].map(([name, path]) => [name, relative(from, path)]),
  })))
}

async function packedLicenses(root: string): Promise<LicenseEntry[] | null> {
  const text = await readFile(join(root, packagedLicenses), 'utf8').catch(() => null)
  if (text === null) return null
  const entries = JSON.parse(text) as (Omit<LicenseEntry, 'surfaces' | 'files'> & { surfaces: string[], files: [string, string][] })[]
  return entries.map(entry => ({
    ...entry,
    surfaces: new Set(entry.surfaces),
    files: new Map(entry.files.map(([name, path]) => [name, join(root, path)])),
  }))
}

export async function readLicenseCatalog(root: string, nativeVersions: NativeVersions = {}): Promise<LicenseEntry[]> {
  const installed = await packedLicenses(root) ?? await installedLicenses(root)
  return [...installed, ...installedNativeNotices(root, nativeVersions)].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version, undefined, { numeric: true }))
}

async function installedLicenses(root: string): Promise<LicenseEntry[]> {
  const entries = new Map<string, LicenseEntry>()
  const visited = new Set<string>()
  const manifests = new Map<string, Promise<PackageManifest | null>>()
  const resolutions = new Map<string, Promise<string | null>>()

  async function visit(directory: string, surface: string, workspace = false): Promise<void> {
    const visitKey = directory + '\0' + surface
    if (visited.has(visitKey)) return
    visited.add(visitKey)
    let pending = manifests.get(directory)
    if (!pending) {
      pending = readManifest(directory)
      manifests.set(directory, pending)
    }
    const manifest = await pending
    if (!manifest) return

    const name = manifest.name
    if (!workspace && typeof name === 'string' && packageName.test(name) && !name.startsWith('@buddy/')) {
      const version = typeof manifest.version === 'string' ? manifest.version : ''
      const id = version ? name + '@' + version : name
      let entry = entries.get(id)
      if (!entry) {
        entry = {
          id, name, version, license: typeof manifest.license === 'string' ? manifest.license : '',
          source: repositoryUrl(manifest.repository), attribution: null,
          surfaces: new Set(), files: new Map(),
        }
        entries.set(id, entry)
        if (name.startsWith('@iconify-json/')) entry.attribution = await iconAttribution(directory)
      }
      if (entry.files.size === 0) {
        const files = await readdir(directory, { withFileTypes: true }).catch(() => [])
        for (const file of files) {
          if (file.isFile() && noticeFile.test(file.name))
            entry.files.set(file.name, join(directory, file.name))
        }
      }
      entry.surfaces.add(surface)
    }

    const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })
    for (const dependency of dependencies) {
      const resolved = await installedPackage(directory, dependency, resolutions)
      if (resolved) await visit(resolved, surface)
    }
  }

  await visit(root, 'App and framework', true)
  await visit(join(root, 'packages/server'), 'Host server', true)
  await visit(join(root, 'packages/drivers'), 'Provider adapters', true)
  await visit(join(root, 'packages/client'), 'Workspace client', true)
  return [...entries.values()]
}

export async function licenseCatalogView(catalog: readonly LicenseEntry[], params: URLSearchParams) {
  const from = workspaceReturn(params.get('from'))
  const query = (params.get('q') ?? '').trim().slice(0, 160)
  const selectedId = params.get('package')
  const selected = catalog.find(entry => entry.id === selectedId)
  const notices = []
  if (selected) {
    for (const [name, path] of [...selected.files].sort(([a], [b]) => a.localeCompare(b))) {
      const text = await readFile(path, 'utf8').catch(() => null)
      if (text) notices.push({ name, text })
    }
  }

  const href = (id?: string) => {
    const search = new URLSearchParams({ from })
    if (query) search.set('q', query)
    if (id) search.set('package', id)
    return catalogPath + '?' + search
  }
  const row = (entry: LicenseEntry) => ({
    id: entry.id,
    name: entry.name,
    version: entry.version,
    license: entry.license,
    surfaces: [...entry.surfaces].sort().join(', '),
    href: href(entry.id),
  })
  return {
    from, query, missing: selectedId !== null && !selected, listHref: href(),
    aboutHref: '/settings/about?' + new URLSearchParams({ from }),
    entries: selected || selectedId !== null ? [] : catalog.map(row),
    selected: selected ? { ...row(selected), source: selected.source, upstreamLicense: selected.upstreamLicense ?? selected.attribution?.licenseUrl ?? '', attribution: selected.attribution } : null,
    notices,
  }
}
