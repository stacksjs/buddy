import { expect, test } from 'bun:test'
import { sshDestination, sshHarnessPort, sshProjectPath } from '../../app/Support/desktop-ssh'
import { openDesktopSshRoute } from '../../app/Support/desktop-ssh-route'

test('SSH accepts an alias, login name, or IPv6 host without argument syntax', () => {
  expect(sshDestination('research-box')).toBe('research-box')
  expect(sshDestination('dev@host.example')).toBe('dev@host.example')
  expect(sshDestination('dev@2001:db8::2')).toBe('dev@2001:db8::2')
  for (const rejected of ['-oProxyCommand=fixture', 'host another', 'host\n', 'ssh://host', 'name@-host', 'host;command']) {
    expect(sshDestination(rejected)).toBeUndefined()
  }
})

test('the remote port and installed project have unambiguous input forms', () => {
  expect(sshHarnessPort(3789)).toBe(3789)
  expect(sshHarnessPort('443')).toBe(443)
  for (const rejected of [0, '-1', '65536', '42:other', '1e3', '443\n']) {
    expect(sshHarnessPort(rejected)).toBeUndefined()
  }
  expect(sshProjectPath("/srv/research team's harness")).toBe("/srv/research team's harness")
  for (const rejected of ['~/harness', 'harness', '/harness\r', '/harness\u0000']) {
    expect(sshProjectPath(rejected)).toBeUndefined()
  }
})

test('the SSH window keeps its origin and drops old sockets while the forward is replaced', async () => {
  const route = await openDesktopSshRoute()
  const backend = (name: string) => Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request)) return
      return new Response(name, { headers: { connection: 'close' } })
    },
    websocket: { message(socket, message) { socket.send(name + ':' + message) } },
  })
  const first = backend('first')
  const second = backend('second')
  const wsUrl = route.origin.replace('http:', 'ws:')
  let socket: WebSocket | undefined
  try {
    route.setTunnel(first.url.origin)
    expect(await (await fetch(route.origin)).text()).toBe('first')
    socket = new WebSocket(wsUrl)
    const echoed = new Promise((resolve, reject) => {
      socket!.addEventListener('open', () => socket!.send('prompt'), { once: true })
      socket!.addEventListener('message', event => resolve(event.data), { once: true })
      socket!.addEventListener('error', reject, { once: true })
    })
    expect(await echoed).toBe('first:prompt')
    const closed = new Promise(resolve => socket!.addEventListener('close', resolve, { once: true }))
    route.setTunnel()
    await closed
    const offline = await fetch(route.origin)
    expect(offline.status).toBe(503)
    expect(offline.headers.get('cache-control')).toBe('no-store')
    expect(await offline.text()).toContain('Reconnecting to Buddy')
    route.setTunnel(second.url.origin)
    expect(await (await fetch(route.origin)).text()).toBe('second')
  }
  finally {
    socket?.close()
    await route.close()
    first.stop(true)
    second.stop(true)
  }
})
