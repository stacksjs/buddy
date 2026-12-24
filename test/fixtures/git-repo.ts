import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'

/** A bare remote, and a clone of it somebody is working in. */
export interface GitFixture {
  /** Bare repository standing in for the git host */
  remote: string
  /** The clone under test */
  checkout: string
  /** Run git in a directory and return trimmed stdout, throwing on failure */
  git: (cwd: string, ...args: string[]) => string
  /** Push a commit to the remote's main branch from a second clone */
  pushAsTeammate: (files: Record<string, string>) => void
  /** Delete everything */
  dispose: () => void
}

function git(cwd: string, ...args: string[]): string {
  const child = Bun.spawnSync({ cmd: ['git', ...args], cwd, stderr: 'pipe', stdout: 'pipe' })
  if (!child.success)
    throw new Error(`git ${args.join(' ')}: ${child.stderr.toString()}`)
  return child.stdout.toString().trim()
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

/** Finished fixtures by initial content; a copy costs a fraction of a clone. */
const templates = new Map<string, string>()

function buildTemplate(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-git-template-')))
  process.on('exit', () => rmSync(root, { recursive: true, force: true }))
  const teammate = join(root, 'teammate')

  git(root, 'init', '--quiet', '--bare', '-b', 'main', 'remote.git')
  git(root, 'init', '--quiet', '-b', 'main', 'teammate')
  writeFiles(teammate, files)
  git(teammate, 'add', '--all')
  git(teammate, ...identity('Teammate'), 'commit', '--quiet', '-m', 'Initial commit')
  git(teammate, 'push', '--quiet', '../remote.git', 'main')
  git(root, 'clone', '--quiet', 'remote.git', 'checkout')
  return root
}

function identity(name: string): string[] {
  return ['-c', `user.name=${name}`, '-c', `user.email=${name.toLowerCase()}@example.test`, '-c', 'commit.gpgsign=false']
}

/**
 * Create a remote with the given files on `main`, and a clone of it.
 *
 * @param files - Contents of the initial commit
 */
export function createGitFixture(files: Record<string, string>): GitFixture {
  const key = JSON.stringify(files)
  const template = templates.get(key) ?? buildTemplate(files)
  templates.set(key, template)

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-git-fixture-')))
  cpSync(template, root, { recursive: true })
  const remote = join(root, 'remote.git')
  const checkout = join(root, 'checkout')
  const teammate = join(root, 'teammate')

  const config = join(checkout, '.git', 'config')
  writeFileSync(config, `${readFileSync(config, 'utf8').replace(/url = .*/, `url = ${remote}`)}
[user]
\tname = Developer
\temail = developer@example.test
[commit]
\tgpgsign = false
`)

  const pushAsTeammate = (changes: Record<string, string>): void => {
    writeFiles(teammate, changes)
    git(teammate, 'add', '--all')
    git(teammate, ...identity('Teammate'), 'commit', '--quiet', '-m', 'Teammate change')
    git(teammate, 'push', '--quiet', remote, 'main')
  }

  return { remote, checkout, git, pushAsTeammate, dispose: () => rmSync(root, { recursive: true, force: true }) }
}
