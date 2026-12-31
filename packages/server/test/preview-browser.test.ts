import { expect, test } from 'bun:test'
import { PreviewBrowser, previewBrowserDestination } from '../src/preview-browser'

test('a host preview resolves only a registered loopback listener and retains the requested page', () => {
  const inventory = [{ url: 'http://127.0.0.1:32789/' }, { url: 'http://[::1]:5678/' }]
  expect(previewBrowserDestination('http://localhost:32789/page?filter=one#target', inventory)?.href)
    .toBe('http://127.0.0.1:32789/page?filter=one#target')
  expect(previewBrowserDestination('http://[::1]:5678/page', inventory)?.pathname).toBe('/page')
  for (const url of [
    'http://127.0.0.1:32790', 'http://[::1]:32789', 'http://127.0.0.2:32789',
    'http://user@localhost:32789', 'https://localhost:32789', 'http://example.com:32789',
  ]) expect(previewBrowserDestination(url, inventory)).toBeUndefined()
})

const executable = process.env.HARNESS_TEST_PREVIEW_CHROMIUM
test.skipIf(!executable)('captures changes from one isolated page and blocks requests to another listener', async () => {
  let outsideRequests = 0
  const outside = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    outsideRequests++
    return new Response('Outside the preview scope.')
  } })
  let documents = 0
  let stateRequests = 0
  let changed = false
  let typed = ''
  let scrollTop = 0
  let renderedLayout = ''
  const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const { pathname: path, searchParams } = new URL(request.url)
    if (path === '/typed') {
      typed = searchParams.get('value') ?? ''
      return new Response(null, { status: 204 })
    }
    if (path === '/scrolled') {
      scrollTop = Number(searchParams.get('top'))
      return new Response(null, { status: 204 })
    }
    if (path === '/state') {
      stateRequests++
      renderedLayout = searchParams.get('layout') ?? ''
      return new Response(changed ? 'red' : 'green')
    }
    if (path === '/nested') return new Response('<!doctype html><button id="inside-frame" style="position:absolute;left:20px;top:24px">Choose</button>', { headers: { 'content-type': 'text/html' } })
    if (path === '/clipped') return new Response('<!doctype html><button id="clipped-button" style="position:absolute;left:20px;top:70px;width:80px;height:40px">Choose</button>', { headers: { 'content-type': 'text/html' } })
    if (path === '/redirect') return Response.redirect(outside.url.href)
    if (path !== '/') return new Response(null, { status: 404 })
    documents++
    return new Response(`<!doctype html><html style="background:green"><body style="height:2300px">
      <input id="preview-field" aria-label="Fixture text" style="position:absolute;left:20px;top:40px">
      <div style="position:absolute;left:650px;top:220px;scale:-1 1;transform-origin:0 0">
        <iframe src="/clipped" style="display:block;width:180px;height:100px;border:4px solid;transform:rotate(90deg);transform-origin:0 0"></iframe>
      </div>
      <div style="position:absolute;left:20px;top:100px;overflow:auto;width:100px;height:60px;border:3px solid">
        <button id="scrolled-control" style="display:block;margin:50px 0 0 75px;width:45px;height:40px">Choose</button>
        <div style="width:200px;height:150px"></div>
      </div>
      <div style="position:absolute;left:225px;top:200px;overflow:hidden;width:85px;height:58px">
        <iframe src="/nested" style="position:absolute;left:25px;top:20px;width:180px;height:100px;border:0"></iframe>
      </div>
      <div style="position:absolute;left:425px;top:220px">
        <div style="overflow:hidden;width:15px;height:15px">
          <button id="escaped-control" style="position:absolute;left:20px;top:20px;width:80px;height:40px">Choose</button>
        </div>
      </div>
      <script>
      document.querySelector('#scrolled-control').parentElement.scrollTo(25, 20);
      const entry = document.querySelector('input');
      entry.addEventListener('input', () => fetch('/typed?value=' + encodeURIComponent(entry.value)));
      addEventListener('scroll', () => fetch('/scrolled?top=' + scrollY));
      setInterval(async () => {
        const layout = [innerWidth, innerHeight, matchMedia('(max-width: 600px)').matches, entry.value].join(':');
        document.documentElement.style.background = await fetch('/state?layout=' + encodeURIComponent(layout)).then(r => r.text());
      }, 200);
      fetch('/redirect').catch(() => {});
      new Image().src = ${JSON.stringify(outside.url.href)};
    </script></body></html>`, { headers: { 'content-type': 'text/html' } })
  } })
  const browser = new PreviewBrowser(executable!)
  const scope = { sessionId: 1, workspaceId: 2, deviceId: 'viewer', tokenHash: 'original' }
  try {
    const id = await browser.open(scope, site.url)
    const initial = await browser.frame(id, scope)
    expect([...initial.slice(0, 2)]).toEqual([0xFF, 0xD8])
    await expect(browser.frame(id, { ...scope, sessionId: 3 })).rejects.toMatchObject({ status: 404 })
    await expect(browser.frame(id, { ...scope, deviceId: 'other' })).rejects.toMatchObject({ status: 404 })
    await expect(browser.frame(id, { ...scope, tokenHash: 'renewed' })).rejects.toMatchObject({ status: 404 })
    const point = { x: 40 / 1024, y: 50 / 720 }
    const pick = { type: 'element', frame: { width: 1024, height: 720 }, url: site.url.href, ...point } as const
    await expect(browser.interact(id, { ...scope, deviceId: 'other' }, pick)).rejects.toMatchObject({ status: 404 })
    await expect(browser.interact(id, scope, { ...pick, url: new URL('/stale', site.url).href })).rejects.toMatchObject({ status: 409 })
    const selection = await browser.interact(id, scope, pick)
    expect(selection?.element).toMatchObject({ tag: 'input', id: 'preview-field', x: 20 / 1024, y: 40 / 720 })
    expect([...selection!.image.slice(0, 2)]).toEqual([0xFF, 0xD8])
    const scrolled = await browser.interact(id, scope, { ...pick, x: 85 / 1024, y: 144 / 720 })
    expect(scrolled?.element).toMatchObject({
      tag: 'button', id: 'scrolled-control', x: 73 / 1024, y: 133 / 720, width: 45 / 1024, height: 30 / 720,
    })
    const nested = await browser.interact(id, scope, { ...pick, x: 280 / 1024, y: 250 / 720 })
    expect(nested?.element).toMatchObject({
      tag: 'button', id: 'inside-frame', x: 270 / 1024, y: 244 / 720, width: 40 / 1024, height: 14 / 720,
    })
    const escaped = await browser.interact(id, scope, { ...pick, x: 455 / 1024, y: 250 / 720 })
    expect(escaped?.element).toMatchObject({
      tag: 'button', id: 'escaped-control', x: 445 / 1024, y: 240 / 720, width: 80 / 1024, height: 40 / 720,
    })
    const transformed = await browser.interact(id, scope, { ...pick, x: 735 / 1024, y: 250 / 720 })
    expect(transformed?.element).toMatchObject({
      tag: 'button', id: 'clipped-button', x: 724 / 1024, y: 244 / 720, width: 30 / 1024, height: 80 / 720,
    })
    await expect(browser.interact(id, { ...scope, deviceId: 'other' }, { type: 'click', ...point }))
      .rejects.toMatchObject({ status: 404 })
    await browser.interact(id, scope, { type: 'click', ...point })
    await browser.interact(id, scope, { type: 'text', text: 'hello π' })
    await browser.interact(id, scope, { type: 'key', key: 'ArrowRight' })
    await browser.interact(id, scope, { type: 'text', text: '!' })
    await browser.interact(id, scope, { type: 'scroll', ...point, dx: 0, dy: 300 })
    const inputDeadline = Date.now() + 5000
    while ((typed !== 'hello π!' || scrollTop !== 300) && Date.now() < inputDeadline) await Bun.sleep(50)
    expect(typed).toBe('hello π!')
    expect(scrollTop).toBe(300)
    changed = true
    const deadline = Date.now() + 7000
    let updated = initial
    while (Buffer.from(initial).equals(updated) && Date.now() < deadline) {
      await Bun.sleep(250)
      updated = await browser.frame(id, scope)
    }
    expect(Buffer.from(initial).equals(updated)).toBe(false)
    const size = { width: 390, height: 844 }
    const oldSize = { width: 1024, height: 720 }
    const resize = browser.interact(id, scope, { type: 'viewport', size })
    await Promise.all([resize, browser.frame(id, scope)])
    await expect(browser.interact(id, scope, { type: 'click', x: 0.5, y: 0.5, frame: oldSize }))
      .rejects.toMatchObject({ status: 409 })
    const resized = Date.now() + 5000
    while (renderedLayout !== '390:844:true:hello π!' && Date.now() < resized) await Bun.sleep(50)
    expect(renderedLayout).toBe('390:844:true:hello π!')
    expect(documents).toBe(1)
    expect(stateRequests).toBeGreaterThan(0)
    expect(outsideRequests).toBe(0)
    await browser.close(id, scope)
    await expect(browser.frame(id, scope)).rejects.toMatchObject({ status: 404 })
  }
  finally {
    browser.stop()
    site.stop(true)
    outside.stop(true)
  }
}, 55_000)

test.skipIf(!executable)('keeps live reload and in-page navigation scoped to the verified listener', async () => {
  let outsideRequests = 0
  const outside = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    outsideRequests++
    return new Response('Unrelated listener')
  } })
  const outsideSocket = new URL('/socket', outside.url)
  outsideSocket.protocol = 'ws:'
  const sockets = new Set<Bun.ServerWebSocket<undefined>>()
  let documents = 0
  let peerAttempts = 0
  let echoed = 0
  const site = Bun.serve<undefined>({
    hostname: '127.0.0.1', port: 0,
    fetch(request, server) {
      const { pathname, searchParams } = new URL(request.url)
      if (pathname === '/socket' && request.headers.get('cookie')?.includes('preview=fixture')
        && server.upgrade(request, { data: undefined, headers: { 'sec-websocket-protocol': 'vite-hmr' } })) return
      if (pathname === '/redirect-socket') return Response.redirect(outsideSocket.href)
      if (pathname === '/reported') {
        if (searchParams.has('blocked')) peerAttempts++
        if (searchParams.has('echo')) echoed++
        return new Response(null, { status: 204 })
      }
      if (pathname !== '/' && pathname !== '/details') return new Response(null, { status: 404 })
      documents++
      return new Response(`<!doctype html><body><h1>Revision ${documents}</h1><script>
        const live = new WebSocket('/socket', 'vite-hmr');
        live.onopen = () => live.send('ping');
        live.onmessage = event => {
          if (event.data === 'reload') location.reload();
          if (event.data === 'pong' && live.protocol === 'vite-hmr') fetch('/reported?echo');
        };
        for (const address of [${JSON.stringify(outsideSocket.href)}, '/redirect-socket']) {
          const denied = new WebSocket(address);
          denied.onclose = () => fetch('/reported?blocked');
        }
      </script></body>`, { headers: { 'content-type': 'text/html', 'set-cookie': 'preview=fixture; Path=/; SameSite=Strict' } })
    },
    websocket: {
      open(socket) { sockets.add(socket) },
      message(socket, message) { if (message === 'ping') socket.send('pong') },
      close(socket) { sockets.delete(socket) },
    },
  })
  const browser = new PreviewBrowser(executable!)
  const scope = { sessionId: 1, workspaceId: 2, deviceId: 'viewer' }
  try {
    const id = await browser.open(scope, site.url)
    await browser.frame(id, scope)
    let deadline = Date.now() + 7000
    while ((echoed < 1 || peerAttempts < 2) && Date.now() < deadline) await Bun.sleep(50)
    expect(echoed).toBe(1)
    expect(peerAttempts).toBe(2)
    expect(outsideRequests).toBe(0)
    expect(documents).toBe(1)
    for (const socket of sockets) socket.send('reload')
    deadline = Date.now() + 7000
    while (echoed < 2 && Date.now() < deadline) await Bun.sleep(50)
    expect(documents).toBe(2)
    expect(echoed).toBe(2)
    expect(outsideRequests).toBe(0)
    async function navigation(path: string, back: boolean, forward: boolean) {
      const expected = { url: new URL(path, site.url).href, back, forward }
      const end = Date.now() + 5000
      do {
        await browser.frame(id, scope)
        const current = browser.navigation(id, scope)
        if (current?.url === expected.url && current.back === back && current.forward === forward) break
        await Bun.sleep(100)
      } while (Date.now() < end)
      expect(browser.navigation(id, scope)).toEqual(expected)
    }
    await navigation('/', false, false)
    await expect(browser.interact(id, scope, { type: 'navigate', url: outside.url.href })).rejects.toMatchObject({ status: 400 })
    await expect(browser.interact(id, scope, { type: 'navigate', url: 'blob:' + site.url.origin + '/fixture' }))
      .rejects.toMatchObject({ status: 400 })
    await browser.interact(id, scope, { type: 'navigate', url: '/details?page=2' })
    await navigation('/details?page=2', true, false)
    await browser.interact(id, scope, { type: 'history', direction: 'back' })
    await navigation('/', false, true)
    await browser.interact(id, scope, { type: 'history', direction: 'forward' })
    await navigation('/details?page=2', true, false)
    const beforeReload = documents
    await browser.interact(id, scope, { type: 'reload' })
    expect(documents).toBe(beforeReload + 1)
    await browser.interact(id, scope, { type: 'history', direction: 'back' })
    await navigation('/', false, true)
    expect(outsideRequests).toBe(0)
    await browser.close(id, scope)
    deadline = Date.now() + 5000
    while (sockets.size && Date.now() < deadline) await Bun.sleep(50)
    expect(sockets.size).toBe(0)
  }
  finally {
    browser.stop()
    site.stop(true)
    outside.stop(true)
  }
}, 55_000)
