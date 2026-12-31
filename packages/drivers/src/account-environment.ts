import type { DriverConfig } from './types'
import process from 'node:process'
import { providerConfigPath } from './cli-driver'
import { piBinary, piEnvironment } from './pi-discovery'

// Ported from apps/server/src/provider/Drivers/ClaudeHome.ts in T3 Code at
// 431da7f4e55b82b386e68a9f32c543fac2efedf5. See T3CODE-LICENSE.md.
const CLAUDE_HOST_SESSION_VARIABLES = [
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION',
]

export function claudeEnvironment(config: DriverConfig, host: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...host, CLAUDE_CODE_ENTRYPOINT: 'harness' }
  for (const name of CLAUDE_HOST_SESSION_VARIABLES) delete env[name]
  delete env.ELECTRON_RUN_AS_NODE
  const home = config.home?.trim()
  if (home) env.CLAUDE_CONFIG_DIR = providerConfigPath(config.workspacePath, home)
  if (config.claudeAutoCompactAfter !== undefined)
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(config.claudeAutoCompactAfter)
  return env
}

export function codexEnvironment(config: DriverConfig, host: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = config.home?.trim()
  if (config.chatGptPlan || config.codexSharedHome) {
    const env: NodeJS.ProcessEnv = { ...host, CODEX_HOME: config.chatGptPlan || !home ? home : providerConfigPath(config.workspacePath, home) }
    delete env.ACCESS_TOKEN
    delete env.OPENAI_API_KEY
    delete env.OPENAI_BASE_URL
    if (config.codexSharedHome) {
      delete env.OPENAI_IDENTITY_TOKEN_FILE
      delete env.OPENAI_SERVICE_ACCOUNT_ID
    }
    return env
  }
  return home ? { ...host, CODEX_HOME: providerConfigPath(config.workspacePath, home) } : host
}

export function codexAccountArgs(config: DriverConfig): string[] {
  return config.codexSharedHome ? ['-c', 'cli_auth_credentials_store="file"'] : []
}

export function kiroEnvironment(config: DriverConfig, host: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...host }
  if (config.home) {
    env.HOME = config.home
    if (process.platform === 'win32') env.USERPROFILE = config.home
  }
  if (config.kiroApiKey === null) delete env.KIRO_API_KEY
  else if (config.kiroApiKey !== undefined) env.KIRO_API_KEY = config.kiroApiKey
  return env
}

export function nativeProviderAuth(kind: 'claude' | 'codex' | 'kiro' | 'pi', config: DriverConfig, action: 'login' | 'logout') {
  if (kind === 'claude') {
    return { argv: [config.binaryPath ?? 'claude', 'auth', action], env: claudeEnvironment(config) }
  }
  if (kind === 'kiro') return { argv: [config.binaryPath ?? 'kiro-cli', action], env: kiroEnvironment(config) }
  if (kind === 'pi') return { argv: [piBinary(config)], env: piEnvironment(config), instruction: `Enter /${action} in Pi.` }
  return { argv: [config.binaryPath ?? 'codex', ...codexAccountArgs(config), action], env: codexEnvironment(config) }
}
