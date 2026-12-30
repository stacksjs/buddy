import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { appRoot, preparedAsset } from './app-root'
import { ASSET_PREFIX } from './assets'

export const CODE_EDITOR_ASSET = `${ASSET_PREFIX}/code-editor.js`
export const CODE_EDITOR_BUNDLE = 'code-editor.js'

let editorSource: Promise<string | undefined> | undefined

/** Bundle the built-in multi-document code editor on demand so initial page loads pay zero grammar weight. */
export async function bundleCodeEditor(): Promise<string | undefined> {
  const entry = join(appRoot, 'packages/server/src/browser-code-editor.ts')
  if (!existsSync(entry)) return
  const result = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'esm',
    minify: true,
  })
  if (result.success) return result.outputs[0]?.text()
}

export async function respondCodeEditorAsset(request: Request): Promise<Response> {
  if (request.method !== 'GET') return new Response('method not allowed', { status: 405, headers: { allow: 'GET' } })
  editorSource ??= preparedAsset(CODE_EDITOR_BUNDLE).then(prepared => prepared ?? bundleCodeEditor()).catch(() => undefined)
  const contents = await editorSource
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
