import type { DesktopStartup } from '../Support/desktop-startup'
import type { CLI } from '@stacksjs/types'
import { rm } from 'node:fs/promises'
import process from 'node:process'
import { directOrigin } from '@harness/server/direct-environment'
import { resolveCraftExecutable } from '@stacksjs/desktop-build'
import { ExitCode } from '@stacksjs/types'
import { sshDestination, sshHarnessPort, sshProjectPath } from '../Support/desktop-ssh'
import { desktopStartupPath, readDesktopStartup } from '../Support/desktop-startup'
import { runDesktopWindow } from '../Support/desktop-window'

export default function (cli: CLI) {
  cli
    .command('host:desktop', 'Open the Buddy desktop window')
    .alias('harness:desktop')
    .option('-p, --port [port]', 'Port for the embedded server', { default: 3789 })
    .option('--craft [path]', 'Path to the craft binary', { default: '' })
    .option('--width [width]', 'Window width', { default: 1280 })
    .option('--height [height]', 'Window height', { default: 820 })
    .option('--tray', 'Show a system tray icon', { default: false })
    .option('--remote', 'Also accept paired devices, so a phone can drive this window', { default: false })
    .option('--connect <origin>', 'Open an existing host in an isolated desktop window')
    .option('--ssh <host>', 'Connect to a Buddy server through an OpenSSH host or alias')
    .option('--ssh-project <path>', 'Installed Buddy project on the SSH host to start if needed')
    .option('--ssh-harness-port <port>', 'Buddy server port on the SSH host', { default: 3789 })
    .option('--local', 'Clear the saved remote address and start the local environment', { default: false })
    .action(async (options: { port?: number | string, craft?: string, width?: number, height?: number, tray?: boolean, remote?: boolean, connect?: string, local?: boolean, ssh?: string, sshProject?: string, sshHarnessPort?: string | number }) => {
      const remote = options.remote === true
      const address = directOrigin(options.connect)
      const sshHost = sshDestination(options.ssh)
      const sshPort = sshHarnessPort(options.sshHarnessPort ?? 3789)
      const sshProject = sshProjectPath(options.sshProject)
      if (options.sshProject !== undefined && (!sshHost || !sshProject)) {
        console.error('Use --ssh-project with --ssh and an absolute project path on the remote host.')
        process.exit(ExitCode.FatalError)
      }
      if (options.ssh !== undefined && (!sshHost || !sshPort || options.connect !== undefined || options.local || remote || options.tray)) {
        console.error('Enter an OpenSSH host or alias and a valid Buddy port. Use --ssh on its own.')
        process.exit(ExitCode.FatalError)
      }
      const preferencePath = desktopStartupPath()
      if (options.local && options.connect !== undefined) {
        console.error('Choose either --local or --connect.')
        process.exit(ExitCode.FatalError)
      }
      if (options.connect !== undefined && !address) {
        console.error('Enter an HTTP or HTTPS address such as https://harness.example.com. Enter the pairing code in the window.')
        process.exit(ExitCode.FatalError)
      }
      if (options.local) await rm(preferencePath, { force: true })
      const explicit: DesktopStartup | undefined = sshHost && sshPort
        ? { kind: 'ssh', host: sshHost, port: sshPort, project: sshProject }
        : address ? { kind: 'direct', origin: address } : undefined
      const startup = explicit ?? await readDesktopStartup(preferencePath)
      if (startup && (remote || options.tray)) {
        console.error('Use --local to start a host with --remote or --tray.')
        process.exit(ExitCode.FatalError)
      }
      let craftBin: string
      try {
        // CRAFT_BIN wins over the installed Craft, for a build of your own.
        craftBin = resolveCraftExecutable(options.craft || undefined)
      }
      catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.FatalError)
      }

      await runDesktopWindow({ ...options, craftBin, startup, oneShot: Boolean(explicit), preferencePath })
    })
}
