import { expect, it } from 'bun:test'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClaudeDriver } from '../src/claude'
import { CodexDriver } from '../src/codex'

it.skipIf(process.platform === 'win32')('generates ephemeral commit text using the selected Codex account', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'harness-commit-generator-'))
  try {
    const binary = join(fixture, 'codex')
    const account = join(fixture, 'account')
    const observed = join(fixture, 'observed.json')
    await writeFile(binary, `#!${process.execPath}
const args = Bun.argv.slice(2)
const schema = await Bun.file(args[args.indexOf('--output-schema') + 1]).json()
await Bun.write(${JSON.stringify(observed)}, JSON.stringify({
  args, schema, home: process.env.CODEX_HOME, cwd: process.cwd(), prompt: await Bun.stdin.text(),
}))
await Bun.write(args[args.indexOf('--output-last-message') + 1], JSON.stringify(schema.properties.title
  ? { title: 'Review the selected edit', body: 'Review the published report.' }
  : { subject: 'Describe the selected edit', body: '', branch: 'feature/selected-edit' }))
`, { mode: 0o700 })
    const result = await CodexDriver.generateCommitMessage!({ workspacePath: fixture, home: account, binaryPath: binary, model: 'fixture-model' }, {
      patch: '+Selected code', includeBranch: true, signal: AbortSignal.timeout(5000),
    })
    expect(result).toEqual({ subject: 'Describe the selected edit', body: '', branch: 'feature/selected-edit' })
    const launch = JSON.parse(await readFile(observed, 'utf8'))
    expect(launch).toMatchObject({
      args: expect.arrayContaining(['--ignore-user-config', '--ephemeral', 'read-only', 'never', 'fixture-model']),
      home: account,
      schema: { required: ['subject', 'body', 'branch'], additionalProperties: false },
    })
    expect(launch.prompt).toContain('+Selected code')
    expect(launch.cwd).not.toBe(fixture)
    expect(await Bun.file(join(launch.cwd, 'message.json')).exists()).toBe(false)

    const plan = { connected: async () => true, accessToken: async () => 'fixture-private-plan-token' }
    await CodexDriver.generateCommitMessage!({ workspacePath: fixture, home: account, binaryPath: binary, chatGptPlan: plan }, {
      patch: '+Selected plan edit', includeBranch: false, signal: AbortSignal.timeout(5000),
    })
    const managed = await readFile(observed, 'utf8')
    expect(JSON.parse(managed)).toMatchObject({
      args: expect.arrayContaining(['model_provider="openai_token_sharing"']),
      home: account, schema: { required: ['subject', 'body'] }, prompt: expect.stringContaining('+Selected plan edit'),
    })
    expect(managed).not.toContain('fixture-private-plan-token')

    const pullRequest = await CodexDriver.generatePullRequestText!({
      workspacePath: fixture, home: account, binaryPath: binary, model: 'fixture-model',
    }, { base: 'main', head: 'feature/selected-edit', patch: '+Published edit', signal: AbortSignal.timeout(5000) })
    expect(pullRequest).toEqual({ title: 'Review the selected edit', body: 'Review the published report.' })
    const prLaunch = JSON.parse(await readFile(observed, 'utf8'))
    expect(prLaunch).toMatchObject({ home: account, schema: { required: ['title', 'body'], additionalProperties: false },
      args: expect.arrayContaining(['--ephemeral', 'read-only', 'never', 'fixture-model']) })
    expect(prLaunch.prompt).toContain('Base branch: main')
    expect(prLaunch.prompt).toContain('Head branch: feature/selected-edit')
    expect(prLaunch.prompt).toContain('+Published edit')
    expect(await Bun.file(join(prLaunch.cwd, 'message.json')).exists()).toBe(false)

    // A review guide reads the checkout it is given, in the same read-only sandbox.
    await CodexDriver.generateReviewGuide!({ workspacePath: fixture, home: account, binaryPath: binary }, {
      cwd: fixture, prompt: 'Explain this request', schema: { type: 'object', properties: { subject: {} } }, signal: AbortSignal.timeout(5000),
    })
    const guide = JSON.parse(await readFile(observed, 'utf8'))
    expect(await realpath(guide.cwd)).toBe(await realpath(fixture))
    expect(guide.args[guide.args.indexOf('--sandbox') + 1]).toBe('read-only')
    expect(guide.args).toContain('project_doc_max_bytes=0')
    expect(guide.args).not.toContain('shell_tool')
    expect(JSON.parse(managed).args).toContain('shell_tool')
  }
  finally { await rm(fixture, { recursive: true, force: true }) }
})

it.skipIf(process.platform === 'win32')('lets Claude read a checkout and nothing more', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'harness-guide-generator-'))
  try {
    const binary = join(fixture, 'claude')
    const observed = join(fixture, 'observed.json')
    await writeFile(binary, `#!${process.execPath}
await Bun.write(${JSON.stringify(observed)}, JSON.stringify({ args: Bun.argv.slice(2), cwd: process.cwd() }))
process.exit(1)
`, { mode: 0o700 })
    await ClaudeDriver.generateReviewGuide!({ workspacePath: fixture, home: join(fixture, 'account'), binaryPath: binary }, {
      cwd: fixture, prompt: 'Explain this request', schema: { type: 'object', properties: {} }, signal: AbortSignal.timeout(10_000),
    }).then(() => { throw new Error('The stand-in cannot answer.') }, () => {})
    const { args, cwd } = JSON.parse(await readFile(observed, 'utf8')) as { args: string[], cwd: string }
    const after = (flag: string) => args[args.indexOf(flag) + 1]
    expect(await realpath(cwd)).toBe(await realpath(fixture))
    expect(after('--permission-mode')).toBe('dontAsk')
    expect(after('--tools')).toBe('Read,Grep,Glob,Bash')
    expect(after('--allowedTools')).toBe('Bash(git diff:*),Bash(git log:*),Bash(git show:*)')
    expect(after('--disallowedTools')).toContain('Bash(git * --output*)')
    expect(args.some(arg => /^--setting-sources(?:=|$)/u.test(arg))).toBe(true)
  }
  finally { await rm(fixture, { recursive: true, force: true }) }
})
