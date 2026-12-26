import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { GuestAccessStore, selectEnvironmentRoute, startHostedRelay } from '../src/hosted-relay'

function nextMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for websocket message')), 4000)
    ws.addEventListener('message', (ev) => {
      clearTimeout(timer)
      resolve(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer))
    }, { once: true })
  })
}

describe('guest access links', () => {
  it('enforces expiry, scope boundaries, session restriction, and immediate revocation', () => {
    const db = new Database(':memory:')
    const store = new GuestAccessStore(db)
    const now = 1_700_000_000_000

    const { grant, token } = store.issue({
      profileId: 1,
      label: 'Design Review Guest',
      scopes: ['thread:read', 'preview:view'],
      sessionIds: [10, 11],
      ttlMs: 3_600_000,
    }, now)
    expect(token.startsWith('hgl_')).toBe(true)
    expect(JSON.stringify(store.list(1))).not.toContain(token)

    expect(store.authenticate(token, { scope: 'thread:read', sessionId: 10, now: now + 1000 })).toMatchObject({ ok: true })
    expect(store.authenticate(token, { scope: 'approval:decide', sessionId: 10, now: now + 1000 })).toEqual({ ok: false, error: 'out-of-scope' })
    expect(store.authenticate(token, { scope: 'thread:read', sessionId: 99, now: now + 1000 })).toEqual({ ok: false, error: 'out-of-scope' })
    expect(store.authenticate(token, { scope: 'thread:read', sessionId: 10, now: now + 3_600_001 })).toEqual({ ok: false, error: 'expired' })

    expect(store.revoke(1, grant.id, now + 2000)).toBe(true)
    expect(store.authenticate(token, { scope: 'thread:read', sessionId: 10, now: now + 2500 })).toEqual({ ok: false, error: 'revoked' })
    db.close()
  })
})

describe('linked environment route failover', () => {
  it('picks preferred healthy route and fails over to relay when direct routes are down', () => {
    const env = {
      id: 'studio-mac',
      name: 'Studio Mac',
      routes: [
        { kind: 'lan' as const, address: 'https://192.168.1.5:3948', priority: 1, healthy: false, lastCheckedAt: 100 },
        { kind: 'tailscale' as const, address: 'https://studio.ts.net', priority: 2, healthy: true, lastCheckedAt: 100 },
        { kind: 'relay' as const, address: 'wss://relay.harness.example/studio-mac', priority: 3, healthy: true, lastCheckedAt: 100 },
      ],
    }
    expect(selectEnvironmentRoute(env, 'lan')?.kind).toBe('tailscale')
    expect(selectEnvironmentRoute(env, 'relay')?.kind).toBe('relay')
    env.routes[1]!.healthy = false
    expect(selectEnvironmentRoute(env)?.kind).toBe('relay')
  })
})

describe('hosted WebSocket relay', () => {
  it('bridges host and client frames, notifies outage on host drop, and revokes cleanly', async () => {
    const relay = startHostedRelay({ port: 0 })
    try {
      const { hostToken, clientToken } = relay.registerHost('env-demo')

      // Unauthorized connection is refused.
      const unauth = await fetch(`http://127.0.0.1:${relay.port}/relay/client/env-demo?token=bad`)
      expect(unauth.status).toBe(401)

      const hostWs = new WebSocket(`${relay.url}/relay/host/env-demo?token=${encodeURIComponent(hostToken)}`)
      await new Promise<void>(resolve => hostWs.addEventListener('open', () => resolve(), { once: true }))
      expect(relay.hostOnline('env-demo')).toBe(true)

      const clientWs = new WebSocket(`${relay.url}/relay/client/env-demo?token=${encodeURIComponent(clientToken)}`)
      const statusMsg = await nextMessage(clientWs)
      expect(JSON.parse(statusMsg)).toEqual({ type: 'relay:host-online', envId: 'env-demo' })

      // Client -> Host -> Client frame delivery.
      const hostReceived = nextMessage(hostWs)
      clientWs.send(JSON.stringify({ t: 'ping', id: 1 }))
      expect(JSON.parse(await hostReceived)).toEqual({ t: 'ping', id: 1 })

      const clientReceived = nextMessage(clientWs)
      hostWs.send(JSON.stringify({ t: 'pong', id: 1 }))
      expect(JSON.parse(await clientReceived)).toEqual({ t: 'pong', id: 1 })

      // Host drop notifies client of outage.
      const offlineMsg = nextMessage(clientWs)
      hostWs.close()
      expect(JSON.parse(await offlineMsg)).toEqual({ type: 'relay:host-offline', envId: 'env-demo' })

      // Host reconnect notifies client of recovery.
      const onlineAgain = nextMessage(clientWs)
      const hostWs2 = new WebSocket(`${relay.url}/relay/host/env-demo?token=${encodeURIComponent(hostToken)}`)
      await new Promise<void>(resolve => hostWs2.addEventListener('open', () => resolve(), { once: true }))
      expect(JSON.parse(await onlineAgain)).toEqual({ type: 'relay:host-online', envId: 'env-demo' })

      // Revocation terminates sockets and rejects future connections.
      expect(relay.revokeEnvironment('env-demo')).toBe(true)
      const afterRevoke = await fetch(`http://127.0.0.1:${relay.port}/relay/client/env-demo?token=${encodeURIComponent(clientToken)}`)
      expect(afterRevoke.status).toBe(401)
      hostWs2.close()
      clientWs.close()
    }
    finally {
      relay.stop()
    }
  })
})
