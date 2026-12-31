import { expect, test } from 'bun:test'
import { createTerminalDock, encodeTerminalModifier } from '../src/browser-terminal-dock'

test('terminal toolbar modifiers encode control bytes and modified arrows', () => {
  for (const [key, expected] of Object.entries({
    u: '\x15', C: '\x03', '@': '\x00', '[': '\x1b', '\\': '\x1c',
    ']': '\x1d', '^': '\x1e', _: '\x1f', '?': '\x7f',
  })) {
    expect(encodeTerminalModifier(key, 'ctrl', true)).toBe(expected)
  }
  expect(encodeTerminalModifier('\x1b[D', 'ctrl', true)).toBe('\x1b[1;5D')
  expect(encodeTerminalModifier('\x1b[C', 'meta', false)).toBe('\x1b[1;3C')
  expect(encodeTerminalModifier('f', 'meta', false)).toBe('\x1bf')
  expect(encodeTerminalModifier('é終', 'meta', true)).toBe('é終')
  for (const key of ['\r', '\t', '\x1b', '\x7f']) {
    expect(encodeTerminalModifier(key, 'meta', false)).toBe('\x1b' + key)
  }
})

test('terminal paste uses Cmd+V on a Mac host and Ctrl+V on other hosts', () => {
  expect(encodeTerminalModifier('v', 'meta', true)).toBeNull()
  expect(encodeTerminalModifier('V', 'ctrl', false)).toBeNull()
  expect(encodeTerminalModifier('v', 'ctrl', true)).toBe('\x16')
  expect(encodeTerminalModifier('v', 'meta', false)).toBe('\x1bv')
})

test('typing during restart focuses the terminal and delivers input only to its replacement', () => {
  const animationFrame = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: () => 1 })
  try {
    const tab = { key: 'old-pane', started: true }
    const replacement = { key: 'new-pane', started: false }
    const frames: Record<string, unknown>[] = []
    let focused = false
    const viewport = {
      dataset: { terminalHost: tab.key },
      focus() { focused = true },
      querySelector() { return null },
      getBoundingClientRect() { return { width: 0, height: 0 } },
    }
    const dock = createTerminalDock({
      target: { workspaceId: 1, sessionId: 2 },
      surface: () => ({ querySelectorAll: () => [viewport] }) as unknown as HTMLElement,
      visible: () => true,
      online: () => true,
      send(frame) { frames.push(frame); return true },
      started() {},
      closed(key, action, input) {
        expect([key, action]).toEqual([tab.key, 'restart'])
        if (input) dock.input(replacement, input)
        dock.show([replacement])
      },
      updateStatus() {},
      clearFailed() {},
    })
    dock.show([tab])
    dock.receive({ t: 'term-opened', termId: 3, shell: 'system', cols: 80, rows: 24, exit: { code: 7 } })
    dock.close(tab.key, 'restart')
    expect(focused).toBe(true)
    dock.keydown(tab, { key: 'z', preventDefault() {} } as KeyboardEvent)
    dock.receive({ t: 'term-error', termId: 3, message: 'Restart did not complete.' })
    dock.close(tab.key, 'restart')
    for (const key of ['a', 'Enter']) dock.keydown(tab, { key, preventDefault() {} } as KeyboardEvent)
    expect(frames.filter(frame => frame.t === 'term-input')).toEqual([])
    dock.receive({ t: 'term-closed', termId: 3 })
    expect(frames.at(-1)).toMatchObject({ t: 'term-open', resumeKey: replacement.key })
    dock.receive({ t: 'term-opened', termId: 4, shell: 'system', cols: 80, rows: 24 })
    expect(frames.filter(frame => frame.t === 'term-input')).toEqual([{ t: 'term-input', termId: 4, data: 'a\r' }])
    dock.dispose()
  }
  finally {
    if (animationFrame) Object.defineProperty(globalThis, 'requestAnimationFrame', animationFrame)
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
  }
})
