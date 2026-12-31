import type { DriverKind, ImportedNativeConversation } from '@harness/contract'
import type { SavedProviderLaunch } from './provider-instances'
import type { ProjectHistoryProvider, RecentHistoryCandidate } from './recent-projects'
import { providerConfigPath } from '@harness/drivers'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { readProjectHistoryMetadata } from './recent-projects'

interface HistoryScope {
  key: string
  roots: string[]
}

function contains(root: string, path: string): boolean {
  const suffix = relative(root, path)
  return Boolean(suffix && suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix))
}

function hasNativeHistory(driver: DriverKind): driver is ProjectHistoryProvider {
  return driver === 'claude' || driver === 'codex' || driver === 'pi'
}

export async function nativeHistoryScope(
  driver: DriverKind,
  project: string,
  launch?: SavedProviderLaunch,
): Promise<HistoryScope | undefined> {
  if (!hasNativeHistory(driver) || launch?.chatGptClientId) return
  const home = driver === 'claude' ? process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude')
    : driver === 'codex' ? process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
      : process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.pi', 'agent')
  const configured = (path: string) => realpath(providerConfigPath(project, path)).catch(() => null)
  const account = await configured(launch?.home || home)
  if (!account) return
  const sessions = driver === 'codex' && launch?.codexSharedHome ? await configured(launch.codexSharedHome) : account
  if (!sessions) return
  const piDirectory = driver === 'pi' && process.env.PI_CODING_AGENT_SESSION_DIR?.trim()
  const directories = driver === 'claude' ? [join(sessions, 'projects')]
    : driver === 'codex' ? [join(sessions, 'sessions'), join(sessions, 'archived_sessions')]
      : [piDirectory ? providerConfigPath(project, piDirectory) : join(sessions, 'sessions')]
  const roots = (await Promise.all(directories.map(configured))).filter(root => root !== null)
  if (!roots.length) return
  const key = new Bun.CryptoHasher('sha256').update(JSON.stringify([driver, account, sessions, piDirectory || null])).digest('hex')
  return { key, roots }
}

export async function nativeImportedConversation(
  candidate: RecentHistoryCandidate,
  project: string,
  accounts: Array<{ providerInstanceId?: number, scope: HistoryScope | undefined }>,
): Promise<{ native: ImportedNativeConversation, providerInstanceId?: number } | undefined> {
  if (!candidate.id || await realpath(candidate.cwd).catch(() => null) !== project) return
  // Claude and Codex use canonical UUIDs. Pi resumes by the verified JSONL file.
  if (candidate.provider !== 'pi' && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(candidate.id)) return
  const matching = accounts.flatMap(account => account.scope?.roots.some(root => contains(root, candidate.path))
    ? [{ ...account, scope: account.scope }] : [])
  if (new Set(matching.map(account => account.scope.key)).size !== 1) return
  const account = matching.find(account => account.providerInstanceId === undefined) ?? matching[0]
  if (!account || (account.providerInstanceId !== undefined && matching.length !== 1)) return
  return {
    providerInstanceId: account.providerInstanceId,
    native: {
      sessionId: candidate.provider === 'pi' ? candidate.path : candidate.id,
      transcriptId: candidate.id,
      transcriptPath: candidate.path,
      historyScope: account.scope.key,
    },
  }
}

export async function canResumeImportedConversation(
  native: ImportedNativeConversation,
  driver: DriverKind,
  project: string,
  launch?: SavedProviderLaunch,
): Promise<boolean> {
  if (!hasNativeHistory(driver)) return false
  const scope = await nativeHistoryScope(driver, project, launch)
  if (!scope || scope.key !== native.historyScope) return false

  // Codex unarchives sessions in the same store when it first resumes them.
  // Paths may move, even while the provider ID still belongs to this account.
  const path = await realpath(native.transcriptPath).catch(() => null)
  if (!path && driver === 'codex')
    return lstat(native.transcriptPath).then(() => false, error => error.code === 'ENOENT')
  if (!path || path !== native.transcriptPath || !scope.roots.some(root => contains(root, path))) return false
  const metadata = await readProjectHistoryMetadata(path, driver, { incomplete: false }).catch(() => undefined)
  return metadata?.id === native.transcriptId && await realpath(metadata.cwd).catch(() => null) === project
}
