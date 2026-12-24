import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { baseBranchOf, detectDefaultBranch } from '../src/utils/base-branch'

const VARIABLES = ['CI_DEFAULT_BRANCH', 'GITHUB_EVENT_PATH']
const saved = Object.fromEntries(VARIABLES.map(name => [name, process.env[name]]))

let root: string
const git = (cwd: string, ...args: string[]): void => {
  const { exitCode, stderr } = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd })
  if (exitCode !== 0)
    throw new Error(stderr.toString())
}

beforeEach(async () => {
  for (const name of VARIABLES)
    delete process.env[name]
  root = await mkdtemp(join(tmpdir(), 'buddy-base-'))
  git(root, 'init', '-q', '-b', 'trunk', 'upstream')
  git(join(root, 'upstream'), 'commit', '-q', '--allow-empty', '-m', 'first')
})

afterEach(async () => {
  for (const name of VARIABLES) {
    if (saved[name] === undefined)
      delete process.env[name]
    else
      process.env[name] = saved[name]
  }
  await rm(root, { recursive: true, force: true })
})

/** A checkout as CI makes it: a remote, and no record of its default branch. */
function ciCheckout(): string {
  const checkout = join(root, 'checkout')
  git(root, 'init', '-q', '-b', 'main', 'checkout')
  git(checkout, 'remote', 'add', 'origin', join(root, 'upstream'))
  return checkout
}

describe('the default branch', () => {
  it('success case - is what a clone recorded', async () => {
    git(root, 'clone', '-q', 'upstream', 'clone')
    expect(await detectDefaultBranch(join(root, 'clone'))).toBe('trunk')
  })

  it('success case - is what the platform says in a CI checkout', async () => {
    const payload = join(root, 'event.json')
    await Bun.write(payload, JSON.stringify({ repository: { default_branch: 'develop' } }))
    process.env.GITHUB_EVENT_PATH = payload
    expect(await detectDefaultBranch(ciCheckout())).toBe('develop')

    process.env.CI_DEFAULT_BRANCH = 'release'
    expect(await detectDefaultBranch(join(root, 'checkout'))).toBe('release')
  })

  it('success case - is asked of the remote when nothing else knows', async () => {
    expect(await detectDefaultBranch(ciCheckout())).toBe('trunk')
  })

  it('failure case - is main without git or a remote', async () => {
    expect(await detectDefaultBranch(root)).toBe('main')
  })

  it('edge case - gives way to the configured branch', async () => {
    expect(await baseBranchOf({ repository: { provider: 'github', owner: 'o', name: 'r', baseBranch: 'next' } }, ciCheckout())).toBe('next')
    expect(await baseBranchOf({}, join(root, 'checkout'))).toBe('trunk')
  })
})
