import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { tailscalePort } from '../../app/Support/tailscale'

test.skipIf(process.platform === 'win32')('publishes and reuses a private root without replacing another Serve route or Funnel', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-tailscale-'))
  const state = join(directory, 'serve.json')
  const calls = join(directory, 'mutations.log')
  const foreground = join(directory, 'foreground.json')
  const host = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: () => new Response(null, { status: 204, headers: { 'x-harness-route-ready': '1' } }),
  })
  try {
    const cli = join(directory, 'tailscale')
    const support = fileURLToPath(new URL('../../app/Support/tailscale.ts', import.meta.url))
    const target = `http://127.0.0.1:${host.port}`
    const authority = 'desk.example.ts.net:8443'
    const initial = { TCP: { '443': { HTTPS: true } }, Web: { 'desk.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:6000' } } } } }
    await writeFile(state, JSON.stringify(initial))
    await writeFile(calls, '')
    await writeFile(join(directory, 'published.json'), JSON.stringify({
      TCP: { ...initial.TCP, '8443': { HTTPS: true } },
      Web: { ...initial.Web, [authority]: { Handlers: { '/': { Proxy: target } } } },
    }))
    await writeFile(cli, `#!/bin/sh
case "$*" in
  'status --json') printf '%s\\n' '{"BackendState":"Running","Self":{"DNSName":"desk.example.ts.net.","CapMap":{"https":[]}}}' ;;
  'serve status --json')
    if test -f "$TAILNET_FIXTURE/foreground.json"; then
      cat "$TAILNET_FIXTURE/foreground.json"
    else
      cat "$TAILNET_FIXTURE/serve.json"
    fi ;;
  'serve --bg --https=8443 --set-path=/ ${target}')
    cat "$TAILNET_FIXTURE/published.json" > "$TAILNET_FIXTURE/serve.json"
    printf 'publish\\n' >> "$TAILNET_FIXTURE/mutations.log" ;;
  'serve --https=9443 --set-path=/ ${target}')
    trap 'unlink "$TAILNET_FIXTURE/foreground.json"; exit 0' INT TERM
    mv "$TAILNET_FIXTURE/foreground-template.json" "$TAILNET_FIXTURE/foreground.json"
    while true; do sleep 0.1; done ;;
  *) exit 4 ;;
esac
`, { mode: 0o700 })
    const execute = async (program: string) => {
      const child = Bun.spawn([
        process.execPath, '--config=/dev/null', '-e',
        `import { ensureTailscaleHttps, openDesktopTailnet } from ${JSON.stringify(support)}; ${program}`,
      ], { env: { ...process.env, PATH: directory + delimiter + process.env.PATH, TAILNET_FIXTURE: directory }, stdout: 'pipe', stderr: 'pipe' })
      const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      return { out: out.trim(), error, code }
    }
    const connect = () => execute(`console.log(await ensureTailscaleHttps(${host.port}, 8443))`)
    expect(await connect()).toMatchObject({ out: 'https://desk.example.ts.net:8443', code: 0 })
    expect(await connect()).toMatchObject({ out: 'https://desk.example.ts.net:8443', code: 0 })
    const configured = JSON.parse(await readFile(state, 'utf8'))
    expect(configured.Web['desk.example.ts.net:443']).toEqual(initial.Web['desk.example.ts.net:443'])
    await writeFile(state, JSON.stringify({ ...configured, AllowFunnel: { [authority]: true } }))
    expect(await connect()).toMatchObject({ code: 1, error: expect.stringContaining('already exposes another route') })
    configured.Web[authority].Handlers['/'].Proxy = 'http://127.0.0.1:4111'
    await writeFile(state, JSON.stringify(configured))
    expect(await connect()).toMatchObject({ code: 1, error: expect.stringContaining('already exposes another route') })
    await writeFile(join(directory, 'foreground-template.json'), JSON.stringify({
      ...configured,
      Foreground: { fixture: {
        TCP: { '9443': { HTTPS: true } },
        Web: { 'desk.example.ts.net:9443': { Handlers: { '/': { Proxy: target } } } },
      } },
    }))
    expect(await execute(`
      const route = await openDesktopTailnet(${host.port}, 9443, new AbortController().signal)
      try { console.log(route.origin) }
      finally { await route.close() }
    `)).toMatchObject({ out: 'https://desk.example.ts.net:9443', code: 0 })
    expect(existsSync(foreground)).toBe(false)
    expect(JSON.parse(await readFile(state, 'utf8'))).toEqual(configured)
    expect(await readFile(calls, 'utf8')).toBe('publish\n')
    expect(tailscalePort()).toBe(443)
    expect(() => tailscalePort('65536')).toThrow('valid Tailscale HTTPS port')
  }
  finally {
    host.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 45_000)
