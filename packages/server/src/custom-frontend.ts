/**
 * Custom frontend directory loader (T3 Code v0.1.18 #51214).
 *
 * Allows serving a user-supplied static frontend bundle from a trusted local
 * directory with strict path-traversal and symlink containment checks.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'

export interface CustomFrontendManifest {
  name: string
  version: string
  entry: string
}

export interface LoadedCustomFrontend {
  rootDir: string
  manifest: CustomFrontendManifest
  entryPath: string
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

function isContainedIn(rootReal: string, candidateReal: string): boolean {
  return candidateReal === rootReal || candidateReal.startsWith(rootReal + sep)
}

export function loadCustomFrontend(directoryPath: string): LoadedCustomFrontend {
  const trimmed = directoryPath.trim()
  if (!trimmed) throw new Error('Custom frontend directory path is required.')
  const resolved = resolve(trimmed)
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new Error('Custom frontend directory does not exist.')
  }
  const rootDir = realpathSync(resolved)

  let manifest: CustomFrontendManifest = {
    name: 'Custom Frontend',
    version: '0.0.0',
    entry: 'index.html',
  }

  const manifestFile = join(rootDir, 'harness-frontend.json')
  if (existsSync(manifestFile)) {
    const raw = JSON.parse(readFileSync(manifestFile, 'utf8')) as Record<string, unknown>
    const entry = typeof raw.entry === 'string' && raw.entry.trim() ? raw.entry.trim().replace(/^\/+/u, '') : 'index.html'
    manifest = {
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : 'Custom Frontend',
      version: typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim().slice(0, 40) : '0.0.0',
      entry,
    }
  }

  const entryCandidate = resolve(rootDir, manifest.entry)
  if (!existsSync(entryCandidate) || !statSync(entryCandidate).isFile()) {
    throw new Error(`Custom frontend entry "${manifest.entry}" was not found.`)
  }
  const entryPath = realpathSync(entryCandidate)
  if (!isContainedIn(rootDir, entryPath)) {
    throw new Error('Custom frontend entry escapes the configured directory.')
  }

  return { rootDir, manifest, entryPath }
}

export function resolveCustomFrontendAsset(
  frontend: LoadedCustomFrontend,
  pathname: string,
): { filePath: string, contentType: string } | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  }
  catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null

  const clean = decoded.replace(/^\/+/u, '')
  if (!clean) {
    return {
      filePath: frontend.entryPath,
      contentType: MIME_BY_EXT[extname(frontend.entryPath).toLowerCase()] ?? 'text/html; charset=utf-8',
    }
  }
  if (clean.split('/').some(seg => seg === '..' || seg === '.')) return null

  const candidate = resolve(frontend.rootDir, clean)
  if (!existsSync(candidate) || !statSync(candidate).isFile()) return null
  const real = realpathSync(candidate)
  if (!isContainedIn(frontend.rootDir, real)) return null

  return {
    filePath: real,
    contentType: MIME_BY_EXT[extname(real).toLowerCase()] ?? 'application/octet-stream',
  }
}
