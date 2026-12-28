import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

/** What Buddy prints for a review with one finding. */
const REVIEW = [
  '## 🔍 Review', '', 'Adds two numbers.', '', '**Review effort:** easy (1/5)', '', '**Findings:** 1 (1 major)', '',
  '<!-- buddy:review v1 -->', 'sum.ts:1', '**🟠 major** · `bug` · confident', '', 'It subtracts.', '',
].join('\n')

export function git(path: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-C', path, ...args])
  if (!result.success) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

export function checkout(folder: string, name: string, remote = `https://github.com/acme/${name}.git`): string {
  const path = join(folder, name)
  mkdirSync(path)
  git(path, 'init', '-q')
  git(path, 'remote', 'add', 'origin', remote)
  return path
}

/**
 * A checkout of `acme/sum` with one bug, and a command that stands in for
 * Buddy's CLI there: a review proposes the fix, an update runs until it is
 * stopped, and anything else says what it was asked.
 */
export function standInBuddy(folder: string): { path: string, cli: () => string[] } {
  const path = checkout(folder, 'sum')
  for (const [key, value] of [['user.name', 'Buddy'], ['user.email', 'buddy@example.test'], ['commit.gpgsign', 'false']] as const) git(path, 'config', key, value)
  writeFileSync(join(path, 'sum.ts'), 'export const sum = (a: number, b: number) => a - b\n')
  writeFileSync(join(path, 'sum.test.ts'), 'import { expect, test } from \'bun:test\'\nimport { sum } from \'./sum\'\ntest(\'adds\', () => expect(sum(2, 3)).toBe(5))\n')
  git(path, 'add', '.')
  git(path, 'commit', '-qm', 'start')
  const cli = join(folder, 'cli.ts')
  writeFileSync(cli, `
import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'update') { console.log('updating'); await Bun.sleep(60_000) }
const file = process.env.BUDDY_DESKTOP_REVIEW_PREVIEW_FILE
if (file) {
  writeFileSync(file, JSON.stringify({ headSha: '${git(path, 'rev-parse', 'HEAD')}', fixes: [{ path: 'sum.ts', line: 1,
    original: 'export const sum = (a: number, b: number) => a - b', replacement: 'export const sum = (a: number, b: number) => a + b' }] }))
  console.log(${JSON.stringify(REVIEW)})
}
else console.log([process.env.GITHUB_REPOSITORY, process.env.GITHUB_TOKEN ? 'signed in' : 'signed out', ...args].join(' '))
`)
  return { path, cli: () => [process.execPath, cli] }
}
