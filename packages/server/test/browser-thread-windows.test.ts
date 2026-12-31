import { afterEach, describe, expect, it } from 'bun:test'
import { createThreadWindow, createThreadWindowHost, staysInThreadWindow, threadWindowAddress } from '../src/browser-thread-windows'

const open: { dispose: () => void }[] = []
afterEach(() => { for (const item of open.splice(0)) item.dispose() })
const settled = () => Bun.sleep(30)

function main() {
  const seen = { threads: [] as readonly number[], links: [] as string[] }
  const host = createThreadWindowHost({ changed: (threads) => { seen.threads = threads }, go: href => seen.links.push(href) })
  open.push(host)
  return { host, seen }
}

function popOut(thread: number, focused = false) {
  const seen = { focus: 0, closed: 0, menu: [] as string[], focused }
  const child = createThreadWindow({
    thread, focused: () => seen.focused, focus: () => { seen.focus++ }, close: () => { seen.closed++ }, menu: action => seen.menu.push(action),
  })
  open.push(child)
  return { child, seen }
}

describe('thread windows', () => {
  it('tells every main window which threads are out, whichever opened first', async () => {
    const before = main()
    const { child } = popOut(4)
    await settled()
    const after = main()
    await settled()
    expect(before.seen.threads).toEqual([4])
    expect(after.seen.threads).toEqual([4])
    child.leave()
    await settled()
    expect(before.seen.threads).toEqual([])
    expect(after.seen.threads).toEqual([])
  })

  it('shows or brings back only the window asked for', async () => {
    const { host, seen } = main()
    const four = popOut(4)
    const five = popOut(5)
    await settled()
    host.show(4)
    host.bringBack(5)
    await settled()
    expect([four.seen.focus, four.seen.closed, five.seen.focus, five.seen.closed]).toEqual([1, 0, 0, 1])
    expect(seen.threads).toEqual([4])
  })

  it('opens a link once, in the main window used last', async () => {
    const first = main()
    const second = main()
    await Bun.sleep(5)
    first.host.focused()
    const { child } = popOut(4)
    expect(await child.openInMain('/s/9')).toBe(true)
    await settled()
    expect(first.seen.links).toEqual(['/s/9'])
    expect(second.seen.links).toEqual([])
  })

  it('says when no main window is left to open a link', async () => {
    const { child } = popOut(4)
    expect(await child.openInMain('/s/9')).toBe(false)
  })

  it('passes a menu choice to the window in front, and to nobody when the main window is', async () => {
    const { host } = main()
    const { child, seen } = popOut(4, true)
    await settled()
    expect(host.viewed()).toBe(4)
    expect(host.menu('toggle-terminal')).toBe(true)
    seen.focused = false
    child.announce()
    await settled()
    expect(seen.menu).toEqual(['toggle-terminal'])
    expect(host.menu('toggle-terminal')).toBe(false)
  })

  it('waits for a main window that is there but slow, instead of taking its place', async () => {
    const held = new Map<string, number>()
    const locks = {
      async request(name: string, _options: unknown, run: () => Promise<void>) {
        held.set(name, (held.get(name) ?? 0) + 1)
        await run()
        held.set(name, held.get(name)! - 1)
      },
      query: async () => ({ held: [...held].filter(([, count]) => count).map(([name]) => ({ name })) }),
    }
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true })
    try {
      void locks.request('harness.main-window', {}, () => Bun.sleep(4000))
      const { child } = popOut(4)
      // Asleep when asked: it reads the question only once it wakes.
      const asked = new BroadcastChannel('harness.thread-windows')
      const heard = new Promise<{ nonce: string }>((resolve) => { asked.onmessage = ({ data }) => data.t === 'find' && resolve(data) })
      const opened = child.openInMain('/s/9')
      const question = await heard
      await Bun.sleep(600)
      asked.postMessage({ t: 'main', nonce: question.nonce, page: 'slow', focusedAt: 1 })
      expect(await opened).toBe(true)
      asked.close()
      const host = main()
      await settled()
      expect(host.seen.threads).toEqual([4])
      child.leave()
      await settled()
      expect((await locks.query()).held.map(lock => lock.name)).not.toContain('harness.thread-window:4')
    }
    finally { Reflect.deleteProperty(navigator, 'locks') }
  })

  it('knows which links still show the same thread', () => {
    const origin = 'http://127.0.0.1:3000'
    expect(threadWindowAddress(4)).toBe('/s/4?window=thread')
    expect(staysInThreadWindow('/s/4#turn-2', 4, origin)).toBe(true)
    expect(staysInThreadWindow('/s/41', 4, origin)).toBe(false)
    expect(staysInThreadWindow('/s/4/subagents/1/x', 4, origin)).toBe(false)
    expect(staysInThreadWindow('https://example.com/s/4', 4, origin)).toBe(false)
  })
})
