import type { PreviewBrowser } from './preview-browser'
import type { PreviewBrowserProfileList, PreviewBrowserProfiles } from './preview-browser-profiles'
import { PreviewProfileError } from './preview-browser-profiles'
import { readRepositoryBody } from './repository-commit'

/** Add, rename, choose, clear, and remove the browser profiles of one Harness profile. */
export async function respondBrowserProfiles(profiles: PreviewBrowserProfiles, browser: PreviewBrowser | null, request: Request, url: URL,
  ownerExists: (id: number) => boolean,
): Promise<Response> {
  const headers = { 'cache-control': 'private, no-store' }
  const fail = (error: string, status: number) => Response.json({ error }, { status, headers })
  const owner = Number(url.searchParams.get('profile'))
  if (!ownerExists(owner)) return fail('That profile is not on this host.', 404)
  const view = async (): Promise<PreviewBrowserProfileList & { available: boolean }> => ({ ...await profiles.list(owner), available: browser !== null })
  const id = url.searchParams.get('id') ?? ''
  try {
    if (request.method === 'GET') return Response.json(await view(), { headers })
    if (request.method === 'DELETE') {
      // Close its previews, and again after, so none can write the old data back.
      await browser?.discardProfile(owner, id)
      await profiles.clear(owner, id, url.searchParams.get('keep') !== '1')
      await browser?.discardProfile(owner, id)
      return Response.json(await view(), { headers })
    }
    if (request.method !== 'POST' && request.method !== 'PUT') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST, PUT, DELETE' } })
    if (!request.headers.get('content-type')?.startsWith('application/json')) return new Response(null, { status: 415, headers })
    const raw = await readRepositoryBody(request, 4096)
    let input: { name?: unknown, selected?: unknown } | null = null
    try { input = raw === null ? null : JSON.parse(raw) }
    catch {}
    if (!input || typeof input !== 'object') return fail('Enter a name.', 400)
    if (request.method === 'POST') await profiles.add(owner, input.name)
    else await profiles.update(owner, id, { ...(input.name === undefined ? {} : { name: input.name }), selected: input.selected === true })
    return Response.json(await view(), { status: request.method === 'POST' ? 201 : 200, headers })
  }
  catch (cause) {
    return cause instanceof PreviewProfileError ? fail(cause.message, cause.status) : fail('Could not save this change. Try again.', 500)
  }
}
