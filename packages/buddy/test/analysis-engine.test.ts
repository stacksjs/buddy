import type { Analyzer } from '../src/analysis/types'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { secretsAnalyzer } from '../src/analysis/analyzers/secrets'
import { commandExists, runAnalyzers } from '../src/analysis/engine'

let root: string

// Put together here, so that no scanner takes the test for a leak.
const AWS_KEY = ['AKIA', 'Q7ZLM2VX9RTB4WNC'].join('')
const ALNUM = 'q7ZlM2vX9rTb4WnCk8PdHs5YgJ3fUa6EeRt1oKiL'

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'buddy-analysis-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function write(path: string, content: string): Promise<void> {
  const full = join(root, path)
  await mkdir(join(full, '..'), { recursive: true })
  await writeFile(full, content)
}

describe('secret scanning', () => {
  it('success case - flags a committed AWS key', async () => {
    await write('src/config.ts', `const key = "${AWS_KEY}"\n`)

    const findings = await secretsAnalyzer.run(['src/config.ts'], root)

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ path: 'src/config.ts', line: 1, severity: 'critical' })
  })

  it('success case - never echoes the credential back', async () => {
    // Quoting the match would copy the secret into the PR thread.
    await write('src/config.ts', `const key = "ghp_${ALNUM}"\n`)

    const findings = await secretsAnalyzer.run(['src/config.ts'], root)

    expect(findings[0].message).not.toContain(ALNUM.slice(0, 8))
    expect(findings[0].message).toContain('rotate it')
  })

  it('success case - reports the right line in a longer file', async () => {
    await write('src/config.ts', `const a = 1\nconst b = 2\nconst key = "${AWS_KEY}"\n`)

    expect((await secretsAnalyzer.run(['src/config.ts'], root))[0].line).toBe(3)
  })

  it('failure case - ignores values that are not credentials', async () => {
    await write('src/config.ts', [
      'const key = "AKIAIOSFODNN7EXAMPLE"',
      `const key = "ghp_${'x'.repeat(36)}"`,
      'const key = "sk-ant-your-key-goes-right-here"',
      `const key = "ghp_${'0'.repeat(36)}"`,
      '.sk-fading-circle-container-wrapper-element-large {}',
      'postgres://user:${DB_PASSWORD}@db.acme.io/app',
      'postgres://postgres:hunter22@localhost:5432/app',
      'postgres://postgres:hunter22@db:5432/app',
      `${AWS_KEY} // buddy:ignore-secret`,
      'if (text.includes("-----BEGIN PRIVATE KEY-----"))',
      '  return true',
    ].join('\n'))

    expect(await secretsAnalyzer.run(['src/config.ts'], root)).toEqual([])
  })

  it('failure case - a word elsewhere on the line does not hide a credential', async () => {
    await write('src/config.ts', `const key = "${AWS_KEY}" // not a placeholder, this is no fake\n`)

    expect(await secretsAnalyzer.run(['src/config.ts'], root)).toHaveLength(1)
  })

  it('edge case - a credential in an example or fixture matters less, but is not ignored', async () => {
    await write('.env.example', `AWS_KEY=${AWS_KEY}\n`)
    await write('test/fixtures/keys.ts', `const k = "${AWS_KEY}"\n`)

    const findings = await secretsAnalyzer.run(['.env.example', 'test/fixtures/keys.ts'], root)

    expect(findings.map(finding => finding.severity)).toEqual(['minor', 'minor'])
  })

  it.each([
    ['aws-secret-key', `aws_secret_access_key = ${ALNUM}`],
    ['stripe-live-key', `rk_live_${ALNUM}`],
    ['slack-webhook', `https://hooks.slack.com/services/T02AB3CD4/B05EF6GH7/${ALNUM.slice(0, 24)}`],
    ['discord-webhook', `https://discord.com/api/webhooks/123456789012345678/${ALNUM}${ALNUM}`],
    ['database-url', 'DATABASE_URL=postgres://app:hunter22x@db.acme.io:5432/app'],
    ['openai-key', `sk-proj-${ALNUM}_${ALNUM}`],
    ['openai-key', `sk-${ALNUM}${ALNUM.slice(0, 8)}`],
  ])('success case - detects %s', async (id, line) => {
    await write('src/config', `one\n${line}\n`)

    const findings = await secretsAnalyzer.run(['src/config'], root)
    expect(findings.map(finding => [finding.category, finding.line])).toEqual([[id, 2]])
  })

  it('success case - reads files of any size and in UTF-16', async () => {
    await write('dump.sql', `${'-- filler\n'.repeat(200_000)}${AWS_KEY}\n`)
    await write('bundle.js', `${'a;'.repeat(700_000)}"${AWS_KEY}"`)
    await writeFile(join(root, 'windows.env'), Buffer.from(`\uFEFFone\r\nKEY=${AWS_KEY}\r\n`, 'utf16le'))
    await writeFile(join(root, 'image.bin'), Buffer.from(`\0\0${AWS_KEY}`))

    const findings = await secretsAnalyzer.run(['dump.sql', 'bundle.js', 'windows.env', 'image.bin'], root)
    expect(findings.map(finding => [finding.path, finding.line])).toEqual([['dump.sql', 200_001], ['bundle.js', 1], ['windows.env', 2]])
  })

  it('failure case - does not flag ordinary code', async () => {
    await write('src/app.ts', 'export function start() { return createServer() }\n')

    expect(await secretsAnalyzer.run(['src/app.ts'], root)).toHaveLength(0)
  })

  it('edge case - skips a file that does not exist', async () => {
    expect(await secretsAnalyzer.run(['missing.ts'], root)).toEqual([])
  })

  it('success case - detects a private key block', async () => {
    await write('key.pem', `-----BEGIN RSA PRIVATE KEY-----\n${ALNUM}\n`)
    await write('key.json', `{"key": "-----BEGIN PRIVATE KEY-----\\n${ALNUM}"}`)

    const findings = await secretsAnalyzer.run(['key.pem', 'key.json'], root)
    expect(findings.map(finding => [finding.path, finding.line, finding.category])).toEqual([['key.pem', 1, 'private-key'], ['key.json', 1, 'private-key']])
  })
})

describe('analyzer selection', () => {
  const marker: Analyzer = {
    name: 'marker',
    filePatterns: ['**/*.ts'],
    available: async () => true,
    run: async files => files.map(path => ({
      path,
      line: 1,
      severity: 'minor' as const,
      category: 'test',
      message: 'ran',
      tool: 'marker',
    })),
  }

  it('success case - runs only analyzers whose file types changed', async () => {
    const result = await runAnalyzers({ files: ['docs/readme.md'], root, analyzers: [marker] })

    // A change touching no TypeScript never pays for a TypeScript analyzer.
    expect(result.ran).toEqual([])
    expect(result.findings).toEqual([])
  })

  it('success case - runs an analyzer whose patterns match', async () => {
    const result = await runAnalyzers({ files: ['src/app.ts'], root, analyzers: [marker] })

    expect(result.ran).toEqual([{ name: 'marker', findings: 1 }])
  })

  it('success case - reports an unavailable analyzer rather than dropping it', async () => {
    // Silently skipping reads as "clean" when it means "not checked".
    const unavailable: Analyzer = { ...marker, name: 'needs-tool', available: async () => false }

    const result = await runAnalyzers({ files: ['src/app.ts'], root, analyzers: [unavailable] })

    expect(result.skipped).toEqual([{ name: 'needs-tool', reason: 'tool not available on this runner' }])
  })

  it('failure case - one analyzer failing does not lose the others', async () => {
    const broken: Analyzer = {
      ...marker,
      name: 'broken',
      run: async () => {
        throw new Error('boom')
      },
    }

    const result = await runAnalyzers({ files: ['src/app.ts'], root, analyzers: [broken, marker] })

    expect(result.findings).toHaveLength(1)
    expect(result.skipped[0]).toMatchObject({ name: 'broken', reason: 'boom' })
  })

  it('success case - config can disable an analyzer', async () => {
    const result = await runAnalyzers({
      files: ['src/app.ts'],
      root,
      analyzers: [marker],
      enabled: { marker: false },
    })

    expect(result.ran).toEqual([])
    expect(result.skipped).toEqual([])
  })

  it('success case - finds a committed secret through the engine', async () => {
    await write('src/leak.ts', `const k = "${AWS_KEY}"\n`)

    const result = await runAnalyzers({ files: ['src/leak.ts'], root })

    expect(result.findings.some(finding => finding.tool === 'secret-scan')).toBe(true)
  })
})

describe('commandExists', () => {
  it('success case - finds a command that exists', async () => {
    expect(await commandExists('git')).toBe(true)
  })

  it('failure case - reports a missing command rather than throwing', async () => {
    expect(await commandExists('definitely-not-a-real-command-xyz')).toBe(false)
  })
})
