import type { ProviderRuntime } from './runtime'
import { McpSignInError } from '@harness/drivers'

/** Start, check, finish, or cancel a sign-in to an MCP server that a thread's agent reported. */
export async function respondMcpSignIn(runtime: Pick<ProviderRuntime, 'startMcpSignIn' | 'finishMcpSignIn' | 'cancelMcpSignIn'>, request: Request, url: URL): Promise<Response> {
  const headers = { 'Cache-Control': 'private, no-store' }
  const id = url.searchParams.get('id') ?? ''
  try {
    if (request.method === 'GET') return Response.json({ signedIn: await runtime.finishMcpSignIn(id) }, { headers })
    if (request.method === 'DELETE') {
      await runtime.cancelMcpSignIn(id)
      return new Response(null, { status: 204, headers })
    }
    if (request.method !== 'POST' && request.method !== 'PUT') return new Response(null, { status: 405, headers })
    if (!request.headers.get('content-type')?.startsWith('application/json')) return new Response(null, { status: 415, headers })
    const input = await request.json().catch(() => null) as { session?: unknown, server?: unknown, address?: unknown } | null
    if (request.method === 'PUT') {
      if (typeof input?.address !== 'string') return new Response(null, { status: 400, headers })
      return Response.json({ signedIn: await runtime.finishMcpSignIn(id, input.address) }, { headers })
    }
    if (!Number.isSafeInteger(input?.session) || typeof input?.server !== 'string') return new Response(null, { status: 400, headers })
    return Response.json(await runtime.startMcpSignIn(input.session as number, input.server) ?? { signedIn: true }, { headers })
  }
  catch (cause) {
    // Other failures can echo addresses or tokens.
    return Response.json({ error: cause instanceof McpSignInError ? cause.message : 'The sign-in did not work. Start again.' }, {
      status: cause instanceof McpSignInError ? 409 : 500, headers,
    })
  }
}
