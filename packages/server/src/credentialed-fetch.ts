/** Long enough for a slow self-hosted server, short enough that a person is still waiting. */
const REQUEST_TIMEOUT = 15_000

/**
 * Send a request that carries the user's token to a service they named.
 *
 * Redirects are refused. `fetch` drops `authorization` when one leaves the
 * origin, but passes on headers it does not know, GitLab's `private-token`
 * among them, so an open redirect would hand the token to wherever it points.
 */
export async function fetchWithCredential(
  service: string,
  fetchImpl: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  let response: Response
  try {
    response = await fetchImpl(url, { ...init, redirect: 'manual', 
      signal: AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT), ...(init.signal ? [init.signal] : [])]) })
  }
  catch (error) {
    if ((error as Error)?.name === 'TimeoutError') throw new Error(`${service} did not answer within ${REQUEST_TIMEOUT / 1000} seconds.`)
    throw new Error(`Could not reach ${service} at ${new URL(url).host}.`)
  }
  if (response.status >= 300 && response.status < 400) {
    const target = URL.parse(response.headers.get('location') ?? '', url)
    void response.body?.cancel().catch(() => {})
    throw new Error(`${service} redirected this request${target ? ` to ${target.origin}` : ''}. Enter its final address instead.`)
  }
  return response
}
