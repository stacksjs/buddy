import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { ChatGptCredentialStore, driverKinds, nativeProviderAuth, prepareCodexHome, startChatGptAuthorization } from '@harness/drivers'
import { addSavedProvider, chatGptCredentialDirectory, kiroCredentialDirectory, KiroCredentialStore, removeSavedProvider, SavedProviderInstances } from '@harness/server'
import { boot, DB_PATH } from '../Support/engine'

function asId(value: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Enter a positive numeric ID.')
  return id
}

async function openSignIn(url: string): Promise<void> {
  const args = [process.platform === 'darwin' ? 'open' : 'xdg-open', url]
  try {
    const subprocess = Bun.spawn(args, { stdout: 'ignore', stderr: 'ignore' })
    if (await subprocess.exited === 0) return
  }
  catch { /* The URL can contain a private sign-in hint. Keep it out of command errors. */ }
  throw new Error('Could not open a browser on this host for ChatGPT sign-in.')
}

function profileAccounts(profileId: number) {
  const accounts = new SavedProviderInstances(DB_PATH)
  try {
    return accounts.list(profileId, process.cwd())
  }
  finally {
    accounts.close()
  }
}

export default function (cli: CLI) {
  cli
    .command('host:provider-add <profile> <driver> <name>', 'Add a named provider account on this host')
    .alias('harness:provider-add')
    .option('--binary [path]', 'Provider executable or command on this host')
    .option('--home [path]', 'Provider account directory on this host')
    .option('--shared-home <path>', 'Share Codex sessions from this directory while keeping login in --home')
    .action((profile: string, driver: string, name: string, options: { binary?: string, home?: string, sharedHome?: string }) => {
      const kind = driverKinds().find(kind => kind === driver)
      if (!kind) throw new Error(`Choose a provider from ${driverKinds().join(', ')}.`)
      const id = addSavedProvider(DB_PATH, asId(profile), { kind, name, binaryPath: options.binary, home: options.home, codexSharedHome: options.sharedHome })
      console.log(`Saved ${name.trim()} (${kind}) as account ${id}.`)
    })

  cli
    .command('host:provider-list <profile>', 'List named provider accounts for a profile')
    .alias('harness:provider-list')
    .action(async (profile: string) => {
      const id = asId(profile)
      const engine = await boot()
      if (!engine.current.profiles.has(id)) throw new Error('No Buddy profile has that ID.')
      const providers = profileAccounts(id)
      if (providers.length === 0) console.log('No named provider accounts have been added.')
      for (const provider of providers)
        console.log(`${provider.id}  ${provider.launch.chatGptClientId ? 'chatgpt-plan' : provider.launch.kiroCredentialId ? 'kiro-api-key' : provider.kind}  ${provider.name}`)
    })

  cli
    .command('host:provider-remove <profile> <account>', 'Remove a named provider account from this profile')
    .alias('harness:provider-remove')
    .action(async (profile: string, account: string) => {
      const profileId = asId(profile)
      const accountId = asId(account)
      const launch = profileAccounts(profileId).find(provider => provider.id === accountId)?.launch
      const clientId = launch?.chatGptClientId
      if (clientId) {
        const store = new ChatGptCredentialStore(chatGptCredentialDirectory())
        if (!(await store.signOut(clientId, { forget: true })).revoked)
          console.log('The host credential was removed. OpenAI revocation could not be confirmed.')
      }
      if (launch?.kiroCredentialId)
        await new KiroCredentialStore(kiroCredentialDirectory()).remove(launch.kiroCredentialId)
      if (!removeSavedProvider(DB_PATH, profileId, accountId))
        throw new Error('No account with that ID belongs to this profile.')
      console.log(`Removed account ${account}.`)
    })

  cli
    .command('host:provider-chatgpt-connect <profile> <name>', 'Connect a ChatGPT plan to Codex on this host')
    .alias('harness:provider-chatgpt-connect')
    .action(async (profile: string, requestedName: string) => {
      if (process.platform === 'win32') throw new Error('The managed ChatGPT preview requires a macOS or Linux host.')
      const profileId = asId(profile)
      const name = requestedName.trim()
      if (!name || name.length > 80) throw new Error('Enter an account name from 1 to 80 characters.')
      if (!(await boot()).current.profiles.has(profileId)) throw new Error('No Buddy profile has that ID.')
      const matching = profileAccounts(profileId).find(account => account.kind === 'codex' && account.name.toLowerCase() === name.toLowerCase())
      if (matching && !matching.launch.chatGptClientId)
        throw new Error('A Codex CLI account already uses that name. Choose another name.')

      const store = new ChatGptCredentialStore(chatGptCredentialDirectory())
      const registration = matching?.launch.chatGptClientId
        ? await store.registration(matching.launch.chatGptClientId)
        : null
      if (matching && !registration) throw new Error('The host registration is missing. Remove this account and connect it again.')

      const attempt = startChatGptAuthorization(await store.hostIdentifier(), registration ?? undefined)
      const completed = attempt.result.then(session => ({ session }), (error: unknown) => ({ error }))
      process.once('SIGINT', attempt.cancel)
      try {
        await openSignIn(attempt.url)
        console.log('Finish ChatGPT sign-in in the browser. Press Ctrl+C to cancel.')
        const result = await completed
        if ('error' in result) throw result.error
        const { session } = result
        await store.saveSession(session, { requireNew: !registration })
        try {
          const id = addSavedProvider(DB_PATH, profileId, { kind: 'codex', name, chatGptClientId: session.clientId })
          console.log(`Connected ${name} as Buddy account ${id}.`)
        }
        catch (error) {
          if (!registration) await store.signOut(session.clientId, { forget: true })
          throw error
        }
      }
      finally {
        process.off('SIGINT', attempt.cancel)
        attempt.cancel()
      }
    })

  cli
    .command('host:provider-chatgpt-disconnect <profile> <account>', 'Disconnect a ChatGPT plan from this host')
    .alias('harness:provider-chatgpt-disconnect')
    .action(async (profile: string, account: string) => {
      const accountId = asId(account)
      const clientId = profileAccounts(asId(profile)).find(provider => provider.id === accountId)?.launch.chatGptClientId
      if (!clientId) throw new Error('Choose a ChatGPT plan account in this profile.')
      const store = new ChatGptCredentialStore(chatGptCredentialDirectory())
      const { revoked } = await store.signOut(clientId)
      console.log(revoked
        ? `Disconnected ChatGPT plan account ${accountId}.`
        : 'The host credential was removed. OpenAI revocation could not be confirmed.')
    })

  cli
    .command('host:provider-auth <workspace> <account>', 'Open a named account’s native login on this host')
    .alias('harness:provider-auth')
    .option('--logout', 'Sign out the selected account', { default: false })
    .action(async (workspaceId: string, accountId: string, options: { logout?: boolean }) => {
      const engine = await boot()
      const workspace = engine.current.workspaces.get(asId(workspaceId))
      if (!workspace?.trusted) throw new Error('Choose a trusted Buddy workspace.')
      const id = asId(accountId)
      const accounts = new SavedProviderInstances(DB_PATH)
      try {
        const account = accounts.list(workspace.profileId, workspace.path).find(account => account.id === id)
        if (!account) throw new Error('The named provider account is unavailable for this workspace.')
        if (account.launch.chatGptClientId)
          throw new Error('Use host:provider-chatgpt-connect or host:provider-chatgpt-disconnect for this account.')
        if (account.launch.kiroCredentialId)
          throw new Error('Manage this Kiro API key in Buddy Settings.')
        if (account.kind !== 'claude' && account.kind !== 'codex' && account.kind !== 'kiro' && account.kind !== 'pi')
          throw new Error('Use the provider’s own login command for this account.')
        const config = { ...account.launch, workspacePath: workspace.path, ...(account.kind === 'kiro' ? { kiroApiKey: null } : {}) }
        if (account.kind === 'codex' && config.codexSharedHome) await prepareCodexHome(config)
        const command = nativeProviderAuth(account.kind, config, options.logout ? 'logout' : 'login')
        if (command.instruction) console.log(command.instruction)
        const child = Bun.spawn(command.argv, { cwd: workspace.path, env: command.env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
        process.exitCode = await child.exited
      }
      finally {
        accounts.close()
      }
    })
}
