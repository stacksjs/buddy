import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

if (process.platform !== 'darwin') throw new Error('This drive uses the macOS OpenSSH server.')

const ssh = Bun.which('ssh')
const keygen = Bun.which('ssh-keygen')
const sshd = Bun.which('sshd') ?? '/usr/sbin/sshd'
if (!ssh || !keygen || !await Bun.file(sshd).exists()) throw new Error('Install OpenSSH to run the preview drive.')

// OpenSSH StrictModes rejects authorized_keys below a shared temp directory.
const dir = await mkdtemp(join(homedir(), '.harness-preview-ssh-'))
const serverLog = join(dir, 'sshd.log')
let daemon: Bun.Subprocess | undefined
let test: Bun.Subprocess | undefined
const interrupt = () => { test?.kill(); daemon?.kill() }
process.once('SIGINT', interrupt)
process.once('SIGTERM', interrupt)

try {
  const user = userInfo().username
  if (!/^[a-z_][a-z0-9_.-]*$/iu.test(user)) throw new Error('This drive needs a local OpenSSH login name.')
  const hostKey = join(dir, 'host')
  const deviceKey = join(dir, 'device')
  const keys = join(dir, 'authorized_keys')
  for (const file of [hostKey, deviceKey]) {
    const result = Bun.spawnSync([keygen, '-q', '-t', 'ed25519', '-N', '', '-f', file])
    if (!result.success) throw new Error('Could not generate the disposable SSH fixture keys.')
  }
  await writeFile(keys, await readFile(deviceKey + '.pub'), { mode: 0o600 })
  const socket = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const port = socket.port
  socket.stop()

  const sshdConfig = join(dir, 'sshd_config')
  await writeFile(sshdConfig, [
    'ListenAddress 127.0.0.1',
    `Port ${port}`,
    `HostKey "${hostKey}"`,
    `AuthorizedKeysFile "${keys}"`,
    `PidFile "${join(dir, 'sshd.pid')}"`,
    `AllowUsers ${user}`,
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'PermitRootLogin no',
    'PermitTTY no',
    'AllowTcpForwarding local',
    'PermitOpen 127.0.0.1:*',
    'ForceCommand /usr/bin/false',
    'UsePAM no',
    '',
  ].join('\n'), { mode: 0o600 })
  const knownHosts = join(dir, 'known_hosts')
  const publicKey = (await readFile(hostKey + '.pub', 'utf8')).trim().split(' ').slice(0, 2).join(' ')
  await writeFile(knownHosts, `[127.0.0.1]:${port} ${publicKey}\n`, { mode: 0o600 })
  const alias = 'harness-preview-ssh-fixture'
  const sshConfig = join(dir, 'ssh_config')
  await writeFile(sshConfig, [
    `Host ${alias}`,
    '  HostName 127.0.0.1',
    `  Port ${port}`,
    `  User ${user}`,
    `  IdentityFile "${deviceKey}"`,
    `  UserKnownHostsFile "${knownHosts}"`,
    '  GlobalKnownHostsFile /dev/null',
    '  IdentitiesOnly yes',
    '  StrictHostKeyChecking yes',
    '',
  ].join('\n'), { mode: 0o600 })
  const bin = join(dir, 'bin')
  await mkdir(bin)
  await writeFile(join(bin, 'ssh'), '#!/bin/sh\nexec "$HARNESS_PREVIEW_TEST_SSH" -F "$HARNESS_PREVIEW_TEST_SSH_CONFIG" "$@"\n', { mode: 0o700 })

  daemon = Bun.spawn([sshd, '-D', '-E', serverLog, '-f', sshdConfig], { stdout: 'ignore', stderr: 'inherit' })
  let ready = false
  for (let attempt = 0; daemon.exitCode === null && attempt < 40; attempt++) {
    try {
      const probe = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } })
      probe.end()
      ready = true
      break
    }
    catch { await Bun.sleep(100) }
  }
  if (!ready) throw new Error('The OpenSSH fixture could not start.\n' + await readFile(serverLog, 'utf8').catch(() => ''))

  test = Bun.spawn([process.execPath, 'test', './packages/server/test/server.test.ts', '-t', 'forwards a paired thread preview'], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HARNESS_PREVIEW_TEST_SSH: ssh,
      HARNESS_PREVIEW_TEST_SSH_CONFIG: sshConfig,
      HARNESS_TEST_PREVIEW_SSH_ALIAS: alias,
    },
    stdout: 'inherit',
    stderr: 'inherit',
    timeout: 120_000,
  })
  process.exitCode = await test.exited
}
finally {
  interrupt()
  await daemon?.exited
  await rm(dir, { recursive: true, force: true })
}
