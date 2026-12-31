import { expect, test } from 'bun:test'
import { stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname } from 'node:path'
import { openDesktopPreviewRelay } from '../../app/Support/desktop-preview-relay'

test.skipIf(process.platform === 'win32')('the HTTPS preview relay accepts only valid requests on a private socket', async () => {
  await expect(openDesktopPreviewRelay('http://example.test')).rejects.toThrow('require HTTPS')
  const relay = await openDesktopPreviewRelay('https://example.test')
  const request = (envelope: object) => new Promise<{ status: number, body: string }>((resolve, reject) => {
    const client = createConnection(relay.path)
    let response = ''
    client.on('connect', () => client.write(JSON.stringify(envelope) + '\n'))
    client.setEncoding('utf8')
    client.on('data', chunk => { response += chunk })
    client.once('error', reject)
    client.once('end', () => resolve(JSON.parse(response)))
  })
  try {
    expect((await stat(dirname(relay.path))).mode & 0o777).toBe(0o700)
    expect(await request({ request: { method: 'GET', sessionId: 1 } })).toMatchObject({ status: 401 })
    const token = 'a'.repeat(43)
    const invalid = await request({ cookie: token, request: { method: 'POST', sessionId: 1, port: 0 } })
    expect(invalid.status).toBe(400)
    expect(invalid.body).not.toContain(token)
  }
  finally { await relay.close() }
  await expect(stat(relay.path)).rejects.toThrow()
})
