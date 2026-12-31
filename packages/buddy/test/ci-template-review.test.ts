import type { GenerateWorkflowsOptions, GeneratedWorkflows, RepositoryInfo } from '../src/setup'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { customSchedulesOf, generateCoreWorkflows, getWorkflowPreset, installedPreset, showFinalInstructions } from '../src/setup'
import { getDefaultLogger, Logger } from '../src/utils/logger'

let dir: string
let originalCwd: string

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'buddy-pipeline-'))
  originalCwd = process.cwd()
  process.chdir(dir)
})

afterEach(async () => {
  process.chdir(originalCwd)
  await fs.rm(dir, { recursive: true, force: true })
})

const generate = (provider: RepositoryInfo['provider'], preset = 'standard', options: GenerateWorkflowsOptions = {}): Promise<GeneratedWorkflows> =>
  generateCoreWorkflows(getWorkflowPreset(preset), { owner: 'group', name: 'repo', provider }, false, Logger.silent(), options)
const read = (file: string): Promise<string> => Bun.file(join(dir, file)).text()

describe('generated GitLab and Bitbucket pipelines', () => {
  it('success case - a new GitLab project includes a pipeline that reviews', async () => {
    expect(await generate('gitlab', 'minimal')).toEqual({
      written: ['.gitlab/buddy.yml', '.gitlab-ci.yml'],
      kept: [],
      notes: [],
      schedule: { update: '0 9 * * 1', dashboard: '0 9 * * 1', check: '30 * * * *' },
    })

    expect(Bun.YAML.parse(await read('.gitlab-ci.yml'))).toEqual({ include: [{ local: '.gitlab/buddy.yml' }] })
    expect(await read('.gitlab/buddy.yml')).toContain('buddy review "$CI_MERGE_REQUEST_IID"')
  })

  it('success case - a new Bitbucket project gets a pipeline that reviews', async () => {
    expect((await generate('bitbucket')).written).toEqual(['bitbucket-pipelines.yml'])
    expect(await read('bitbucket-pipelines.yml')).toContain('buddy review "$BITBUCKET_PR_ID"')
  })

  it('failure case - a pipeline that is there already is left alone', async () => {
    await Bun.write('.gitlab-ci.yml', 'test:\n  script: make test\n')
    await Bun.write('bitbucket-pipelines.yml', 'pipelines:\n  default: []\n')

    const gitlab = await generate('gitlab')
    const bitbucket = await generate('bitbucket')

    expect(await read('.gitlab-ci.yml')).toBe('test:\n  script: make test\n')
    expect(gitlab).toMatchObject({ written: ['.gitlab/buddy.yml'], kept: ['.gitlab-ci.yml'] })
    expect(gitlab.notes.join()).toContain('include:\n  - local: .gitlab/buddy.yml')
    expect(await read('bitbucket-pipelines.yml')).toBe('pipelines:\n  default: []\n')
    expect(bitbucket.notes.join()).toContain('buddy-update:')
  })

  it('edge case - nothing is left to do once the file is included', async () => {
    await Bun.write('.gitlab-ci.yml', 'include:\n  - local: /.gitlab/buddy.yml\ntest:\n  script: make test\n')
    expect(await generate('gitlab')).toMatchObject({ kept: [], notes: [] })
  })
})

describe('running setup again', () => {
  const FILE = '.github/workflows/buddy.yml'

  it('success case - replaces a file nobody edited', async () => {
    await generate('github', 'minimal')
    const before = await read(FILE)
    expect((await generate('github', 'minimal')).written).toContain(FILE)
    expect(await read(FILE)).toBe(before)

    await generate('github', 'security')
    expect(await read(FILE)).toContain(`cron: '0 */4 * * *'`)
    expect(Bun.YAML.parse(await read(FILE))).toHaveProperty('jobs')
  })

  it('success case - keeps the action versions Buddy updated', async () => {
    await generate('github', 'minimal')
    const updated = (await read(FILE)).replaceAll('actions/checkout@v4', 'actions/checkout@0123abc # v9.1.0')
    await Bun.write(FILE, updated.replaceAll('\n', '\r\n'))

    await generate('github', 'security')

    expect(await read(FILE)).toContain('uses: actions/checkout@0123abc # v9.1.0')
    expect(await read(FILE)).not.toContain('actions/checkout@v4')
    expect(await read(FILE)).toContain(`cron: '0 */4 * * *'`)
  })

  it('failure case - keeps edits unless told to replace them', async () => {
    await generate('github', 'minimal')
    const edited = (await read(FILE)).replace('jobs:', 'env:\n  MINE: yes\n\njobs:')
    await Bun.write(FILE, edited)

    expect(await generate('github', 'security')).toMatchObject({ kept: [FILE] })
    expect(await read(FILE)).toBe(edited)

    const asked: string[] = []
    const { kept } = await generate('github', 'security', {
      shouldReplace: (file) => {
        asked.push(file)
        return true
      },
    })
    expect([asked, kept]).toEqual([[FILE], []])
    expect(await read(FILE)).not.toContain('MINE')
  })

  it('edge case - a file from an older Buddy has no telling, so it is kept', async () => {
    await generate('github', 'minimal')
    const unmarked = (await read(FILE)).replace(/^.*\n/, '')
    await Bun.write(FILE, unmarked)

    expect(await generate('github', 'minimal')).toMatchObject({ kept: [FILE] })
    expect(installedPreset()).toBe('minimal')
  })

  it('success case - remembers the preset', async () => {
    expect(installedPreset()).toBeNull()
    await generate('github', 'high-frequency')
    expect(installedPreset()).toBe('high-frequency')
  })

  it('success case - takes custom schedules from the config', () => {
    expect(customSchedulesOf({ workflows: { custom: [{ name: 'nightly', schedule: '0 1 * * *', strategy: 'patch' }] } }))
      .toEqual([{ name: 'nightly', schedule: '0 1 * * *', strategy: 'patch', autoMerge: false }])
    expect(customSchedulesOf({})).toEqual([])
  })
})

it('success case - the closing instructions are for the platform in use', async () => {
  const lines: string[] = []
  const info = spyOn(getDefaultLogger(), 'info').mockImplementation((line: string) => void lines.push(line))
  await showFinalInstructions({ owner: 'group', name: 'repo', provider: 'gitlab' }, false, { written: ['.gitlab/buddy.yml'], kept: ['.gitlab-ci.yml'], notes: ['Add this'] })
  info.mockRestore()

  const text = lines.join('\n')
  expect(text).toContain('.gitlab-ci.yml (yours, not changed)')
  expect(text).toContain('git add .gitlab/buddy.yml buddy.config.ts')
  expect(text).toContain('BUDDY_JOB=update')
  expect(text).toContain('Add this')
  expect(text).not.toMatch(/github/i)
})
