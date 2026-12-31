import { expect, it } from 'bun:test'
import { providerReleases } from '../src/provider-releases'

it('compares installed versions without downgrading or crossing OpenCode major lines', async () => {
  const requests: string[] = []
  const check = providerReleases(async (url) => {
    requests.push(url)
    const name = url.slice('https://registry.npmjs.org/'.length, -'/latest'.length)
    return Response.json({ name, version: name === 'opencode-ai' ? '1.2.3' : '2.4.0' })
  })
  const [oldCodex, newCodex] = await Promise.all([
    check('codex', 'codex-cli 2.3.8'),
    check('codex', 'codex-cli 2.5.0-alpha.1'),
  ])
  expect(oldCodex).toEqual({ installed: '2.3.8', latest: '2.4.0' })
  expect(newCodex).toBeUndefined()
  expect(await check('codex', 'v2.4.0')).toBeUndefined()
  expect(await check('opencode', '1.1.0')).toEqual({ installed: '1.1.0', latest: '1.2.3' })
  expect(await check('opencode', '2.1.0')).toEqual({ installed: '2.1.0', latest: '2.4.0' })
  expect(await check('opencode', '3.1.0')).toBeUndefined()
  expect(await check('cursor', '1.0.0')).toBeUndefined()
  expect(await check('claude', 'unrecognized version')).toBeUndefined()
  expect(requests).toEqual([
    'https://registry.npmjs.org/@openai/codex/latest',
    'https://registry.npmjs.org/opencode-ai/latest',
    'https://registry.npmjs.org/@opencode/cli/latest',
  ])
})

it('backs off after a failed lookup and rejects mislabeled package metadata', async () => {
  let now = 0
  let requests = 0
  const check = providerReleases(async () => {
    requests++
    if (requests === 1) throw new Error('offline')
    if (requests === 2) return Response.json({ name: '@example/fake', version: '9.9.9' })
    return Response.json({ name: '@earendil-works/pi-coding-agent', version: '2.1.0' })
  }, () => now)
  expect(await check('pi', '2.0.0')).toBeUndefined()
  expect(await check('pi', '2.0.0')).toBeUndefined()
  expect(requests).toBe(1)
  now += 60_000
  expect(await check('pi', '2.0.0')).toBeUndefined()
  now += 60_000
  expect(await check('pi', '2.0.0')).toEqual({ installed: '2.0.0', latest: '2.1.0' })
  expect(requests).toBe(3)
})
