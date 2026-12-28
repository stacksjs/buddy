/**
 * Sending to a web address an agent chose, without reaching anything private.
 *
 * The name is looked up once, every address it has must be public, and the
 * connection goes to the address that was checked. A name cannot pass the check
 * and then lead somewhere else. Redirects and proxy settings are not followed.
 *
 * Adapted from T3 Code pull request #41141 (MIT, T3 Tools Inc.),
 * apps/server/src/mcp/McpWebhookTransport.ts. Harness also refuses the networks
 * this computer is on, which can use public IPv6 addresses.
 */

import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

const timeoutMs = 10_000
const answerLimit = 8192

// The IANA special-purpose ranges. IPv6 must also be global unicast, which
// leaves out every form that holds an IPv4 address.
const reservedV4 = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) reservedV4.addSubnet(network, prefix, 'ipv4')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const reservedV6 = new BlockList()
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) reservedV6.addSubnet(network, prefix, 'ipv6')

export function isPublicAddress(address: string, interfaces = networkInterfaces()): boolean {
  const family = isIP(address)
  if (!family) return false
  const type = family === 4 ? 'ipv4' : 'ipv6'
  if (family === 4 ? reservedV4.check(address, type) : !globalV6.check(address, type) || reservedV6.check(address, type)) return false
  const own = new BlockList()
  for (const item of Object.values(interfaces).flat()) {
    const prefix = Number(item?.cidr?.split('/')[1])
    if (item && isIP(item.address) === family && Number.isInteger(prefix)) own.addSubnet(item.address, prefix, type)
  }
  return !own.check(address, type)
}

/** Why something could not be delivered, in the words the MCP events standard allows. */
export type DeliveryFailure = 'connection_refused' | 'timeout' | 'tls_error' | 'http_4xx' | 'http_5xx' | 'challenge_failed'
export class DeliveryError extends Error {
  constructor(readonly reason: DeliveryFailure) { super(reason) }
}

export interface PostOptions { headers: Record<string, string>, body: string, signal: AbortSignal, /** Return the answer, which is otherwise dropped unread. */ read?: boolean }
export type PostPublic = (url: URL, options: PostOptions) => Promise<{ status: number, body: string }>

/** POST to a public HTTPS address. `resolve` stands in for DNS in tests. */
export async function postPublic(url: URL, { headers, body, signal, read }: PostOptions, resolve: (host: string) => Promise<LookupAddress[]> = host => lookup(host, { all: true })): Promise<{ status: number, body: string }> {
  if (url.protocol !== 'https:') throw new DeliveryError('connection_refused')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  const host = url.hostname.replace(/^\[(.*)\]$/u, '$1')
  const late = new Promise<never>((_, reject) => {
    if (deadline.aborted) reject(new DeliveryError('timeout'))
    deadline.addEventListener('abort', () => reject(new DeliveryError('timeout')), { once: true })
  })
  const literal = isIP(host)
  const addresses = literal ? [{ address: host, family: literal }] : await Promise.race([resolve(host).catch(() => []), late])
  late.catch(() => {})
  // A private address reads the same as one that does not answer, so this says nothing about the network.
  if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) throw new DeliveryError('connection_refused')
  const checked = addresses.find(({ family }) => family === 4) ?? addresses[0]!
  return await new Promise((done, fail) => {
    const refuse = (error: unknown) => {
      const code = String((error as { code?: unknown } | null)?.code ?? '')
      fail(new DeliveryError(deadline.aborted ? 'timeout' : /TLS|SSL|CERT|SELF_SIGNED|UNABLE_TO/u.test(code) ? 'tls_error' : 'connection_refused'))
    }
    const outgoing = request({
      host, port: url.port || 443, path: url.pathname + url.search, method: 'POST', agent: false, signal: deadline,
      headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
      lookup: (_name, options, callback) => {
        if (options.all) (callback as unknown as (error: null, all: LookupAddress[]) => void)(null, [checked])
        else callback(null, checked.address, checked.family)
      },
    }, (response) => {
      const status = response.statusCode ?? 0
      if (!read) {
        response.destroy()
        return done({ status, body: '' })
      }
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        text += chunk
        if (text.length > answerLimit) {
          response.destroy()
          fail(new DeliveryError('challenge_failed'))
        }
      })
      response.on('end', () => done({ status, body: text }))
      response.on('error', refuse)
    })
    outgoing.on('error', refuse)
    outgoing.end(body)
  })
}
