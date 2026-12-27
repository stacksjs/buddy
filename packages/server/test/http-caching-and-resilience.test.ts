import { describe, expect, test } from 'bun:test'
import { gunzipSync } from 'node:zlib'
import {
  conditionalCompressedJson,
  matchesConditionalHeaders,
  matchesIfNoneMatch,
  weakFileEtag,
} from '../src/http-caching'
import { EventLoopStallMonitor, SocketHeartbeatController } from '../src/runtime-resilience'

describe('HTTP conditional caching, compression, event-loop stall monitor, and WS heartbeat', () => {
  test('implements RFC 9110 ETag/If-None-Match 304 responses and gzip compression', async () => {
    expect(matchesIfNoneMatch('W/"abc", "def"', '"abc"')).toBe(true)
    expect(matchesIfNoneMatch('*', 'W/"123"')).toBe(true)
    expect(weakFileEtag(4096, 1700000000000)).toMatch(/^W\/"1000-[0-9a-f]+"$/u)
    expect(matchesConditionalHeaders({
      ifModifiedSince: 'Sat, 26 Dec 2026 12:00:00 GMT',
      lastModified: 'Sat, 26 Dec 2026 11:00:00 GMT',
    })).toBe(true)

    const payload = { items: Array.from({ length: 80 }, (_, i) => ({ id: i, text: 'hello world repeated payload' })) }
    const req1 = new Request('http://127.0.0.1/api/test', {
      headers: { 'accept-encoding': 'gzip, deflate' },
    })
    const res1 = conditionalCompressedJson(req1, payload)
    expect(res1.status).toBe(200)
    expect(res1.headers.get('content-encoding')).toBe('gzip')
    const etag = res1.headers.get('etag')!
    expect(etag).toMatch(/^W\/"/u)
    const inflated = JSON.parse(gunzipSync(Buffer.from(await res1.arrayBuffer())).toString('utf8'))
    expect(inflated.items.length).toBe(80)

    const req2 = new Request('http://127.0.0.1/api/test', {
      headers: { 'if-none-match': etag },
    })
    const res2 = conditionalCompressedJson(req2, payload)
    expect(res2.status).toBe(304)
  })

  test('tracks event-loop stalls and sends WebSocket idle heartbeats', () => {
    const monitor = new EventLoopStallMonitor({ warningMs: 200, criticalMs: 1500, maxHistory: 5 })
    monitor.recordLag(50)
    monitor.recordLag(320)
    monitor.recordLag(2100)
    const snap = monitor.snapshot()
    expect(snap.stallCount).toBe(2)
    expect(snap.criticalStallCount).toBe(1)
    expect(snap.maxLagMs).toBe(2100)
    expect(snap.recentStalls.map(s => s.severity)).toEqual(['warning', 'critical'])

    let now = 10_000
    const frames: string[] = []
    const hb = new SocketHeartbeatController(frame => frames.push(frame), {
      intervalMs: 20_000,
      now: () => now,
    })
    expect(hb.tick()).toBe(false)
    now += 15_000
    hb.markWrite()
    now += 10_000
    expect(hb.tick()).toBe(false)
    now += 10_000
    expect(hb.tick()).toBe(true)
    expect(frames).toEqual(['{"t":"pong"}'])
    hb.stop()
  })
})
