import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { appRoot, preparedAsset } from './app-root'
import { ASSET_PREFIX } from './assets'

export const TRANSCRIPT_HIGHLIGHT_WORKER = `${ASSET_PREFIX}/transcript-highlight.js`

let workerSource: Promise<string | undefined> | undefined

export const HIGHLIGHT_WORKER = 'transcript-highlight.js'

/** Bundle the worker from this checkout's sources. */
export async function bundleHighlightWorker(): Promise<string | undefined> {
  const entry = join(appRoot, 'packages/server/src/transcript-highlight-worker.ts')
  if (!existsSync(entry)) return
  const license = await Bun.file(new URL('../LICENSE', import.meta.resolve('highlight.js'))).text()
  const result = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'esm',
    minify: true,
    banner: '/*!\n' + license + '\n*/',
  })
  if (result.success) return result.outputs[0]?.text()
}

export async function respondTranscriptHighlightWorker(request: Request): Promise<Response> {
  if (request.method !== 'GET') return new Response('method not allowed', { status: 405, headers: { allow: 'GET' } })
  workerSource ??= preparedAsset(HIGHLIGHT_WORKER).then(prepared => prepared ?? bundleHighlightWorker()).catch(() => undefined)
  const contents = await workerSource
  if (contents === undefined) return new Response('not found', { status: 404 })

  const etag = '"' + Bun.hash(contents).toString(16) + '"'
  const headers = {
    'cache-control': 'private, no-cache',
    'etag': etag,
    'content-type': 'text/javascript; charset=utf-8',
    'x-content-type-options': 'nosniff',
  }
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
  return new Response(contents, { headers })
}
