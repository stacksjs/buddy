import { expect, it } from 'bun:test'
import { tmpdir } from 'node:os'
import { Pty } from '../src/pty'

it('delivers a paste larger than the terminal can hold at once, whole and in order', async () => {
  // A terminal holds a few KB of unread input. The program reads late, so most
  // of this is refused at first and has to be offered again.
  const paste = Array.from({ length: 20_000 }, (_, line) => String(line).padStart(6, '0')).join('\n') + '\n'
  const pty = new Pty({
    cwd: tmpdir(), cols: 80, rows: 24, shell: '/bin/sh',
    command: `stty raw -echo; printf ready; sleep 0.5; head -c ${paste.length} | shasum -a 256`,
  })
  let output = ''
  const finished = new Promise<void>((resolve) => { pty.onExit(() => resolve()) })
  await new Promise<void>((resolve) => {
    pty.onData((chunk) => {
      output += chunk
      if (output.includes('ready')) resolve()
    })
  })
  pty.write(paste)
  await finished
  expect(output).toContain(new Bun.CryptoHasher('sha256').update(paste).digest('hex'))
}, 30_000)
