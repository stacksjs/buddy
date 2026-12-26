import { emptyState } from '@harness/engine'
import { expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { respondWorkflows } from '../src/workflows/http'
import { WorkflowRunner } from '../src/workflows/runner'
import { requestedDefinitionSource, workflowForm, workflowWorkspace } from '../src/workflows/workspace'

const body = `export default {
  name: 'report', version: 2, run: input => input,
  schedules: [{ id: 'minute', profile: 1, everyMs: 60000 }],
}
`

it('reads the source the host loaded for a workflow and refuses anything else', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-definition-source-'))
  const file = join(directory, 'report.ts')
  writeFileSync(file, body)
  const state = emptyState()
  state.profiles.set(1, { id: 1, name: 'Profile 1', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })
  let runner: WorkflowRunner | undefined
  try {
    runner = await WorkflowRunner.open(file, join(directory, 'state.sqlite'), () => state)
    const read = await runner.definitionSource('report')
    expect(read).toMatchObject({ workflow: 'report', file: 'report.ts', source: body, changed: false })
    expect('revision' in read && read.revision).toMatch(/^[\da-f]{64}$/u)
    expect(await runner.definitionSource('absent')).toEqual({ error: 'missing' })
    expect(await runner.definitionSource('not a name')).toEqual({ error: 'invalid' })
    expect(await runner.definitionSource(7)).toEqual({ error: 'invalid' })

    const url = (query: string) => new URL('http://127.0.0.1/workflows/source' + query)
    const get = (query: string) => respondWorkflows(runner!, 1, new Request(url(query)), url(query))
    expect((await get('?workflow=report')).status).toBe(200)
    expect(await (await get('?workflow=report')).json()).toMatchObject({ file: 'report.ts' })
    expect((await get('?workflow=absent')).status).toBe(404)
    expect((await get('?workflow=not a name')).status).toBe(400)
    expect((await get('')).status).toBe(400)
    // A read is a GET, like the other workflow reads beside it.
    const post = new Request(url('?workflow=report'), { method: 'POST' })
    expect((await respondWorkflows(runner, 1, post, url('?workflow=report'))).status).toBe(405)

    // Bun keeps a module it has resolved, so the host still runs what it loaded.
    // An edit reads back as changed, against the revision that is still in force.
    writeFileSync(file, body + '// reviewed\n')
    const edited = await runner.definitionSource('report')
    expect(edited).toMatchObject({ changed: true, source: body + '// reviewed\n' })
    expect('revision' in edited && edited.revision).toBe('revision' in read ? read.revision : '')
    expect((await get('?workflow=report')).status).toBe(200)
    // Putting the file back as it was settles the notice again.
    writeFileSync(file, body)
    expect(await runner.definitionSource('report')).toMatchObject({ changed: false })

    // The file going away is told apart from a workflow this host never had.
    rmSync(file)
    expect(await runner.definitionSource('report')).toEqual({ error: 'unreadable' })
    expect((await get('?workflow=report')).status).toBe(409)
  }
  finally {
    runner?.stop()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('opens one definition’s source on the Definitions page and closes it again', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-definition-page-'))
  const file = join(directory, 'report.ts')
  writeFileSync(file, body)
  const state = emptyState()
  state.profiles.set(1, { id: 1, name: 'Profile 1', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })
  let runner: WorkflowRunner | undefined
  try {
    runner = await WorkflowRunner.open(file, join(directory, 'state.sqlite'), () => state)
    const query = (values: Record<string, string>) => new URLSearchParams({ view: 'workspace', profile: '1', ...values })

    // The source is asked for only on the page that shows it.
    expect(requestedDefinitionSource(query({ source: 'report' }))).toBe('')
    expect(requestedDefinitionSource(query({ page: 'definitions', source: 'report' }))).toBe('report')
    expect(requestedDefinitionSource(query({ page: 'definitions', source: 'not a name' }))).toBe('')
    expect(requestedDefinitionSource(query({ page: 'definitions' }))).toBe('')

    const closed = workflowWorkspace(runner, state, 1, query({ page: 'definitions' }))
    expect(closed.definitionSource).toBeNull()
    expect(closed.definitions[0]).toMatchObject({ file: 'report.ts', sourceOpen: false })
    // Closed, the link opens this definition; open, it closes it again.
    expect(closed.definitions[0]?.sourceHref).toContain('source=report')

    const asked = query({ page: 'definitions', source: 'report' })
    const open = workflowWorkspace(runner, state, 1, asked, undefined, await runner.definitionSource('report'))
    expect(open.definitionSource).toMatchObject({ source: body, message: '', state: 'loaded',
      note: 'Editing the file takes effect when the host restarts.' })
    expect(open.definitions[0]).toMatchObject({ sourceOpen: true })
    expect(open.definitions[0]?.sourceHref).not.toContain('source=')

    // An edited file is named as changed, so the page does not promise the host
    // is running what the reader is looking at.
    writeFileSync(file, body + 'export const note = 1\n')
    const drifted = workflowWorkspace(runner, state, 1, asked, undefined, await runner.definitionSource('report'))
    expect(drifted.definitionSource).toMatchObject({ state: 'changed',
      note: 'This file has changed since the host loaded it. The host still runs the revision above, so restart it to pick the edit up.' })

    const gone = workflowWorkspace(runner, state, 1, asked, undefined, { error: 'unreadable' })
    expect(gone.definitionSource).toMatchObject({ workflow: 'report', source: '', state: '', note: '', message: 'The file could not be read. Check it is still on the host.' })
  }
  finally {
    runner?.stop()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('writes a definition back to its own file and refuses anything else', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-definition-save-'))
  const file = join(directory, 'report.ts')
  writeFileSync(file, body)
  const state = emptyState()
  state.profiles.set(1, { id: 1, name: 'Profile 1', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })
  let runner: WorkflowRunner | undefined
  try {
    runner = await WorkflowRunner.open(file, join(directory, 'state.sqlite'), () => state)
    const read = await runner.definitionSource('report')
    const baseline = 'baseline' in read ? read.baseline : ''
    expect(baseline).toMatch(/^[\da-f]{64}$/u)
    expect('editable' in read).toBe(false)

    const edited = body + '// saved from the app\n'
    expect(await runner.saveDefinitionSource('report', edited, baseline)).toEqual({ workflow: 'report', file: 'report.ts' })
    expect(readFileSync(file, 'utf8')).toBe(edited)
    // The write leaves nothing beside the file for a later load to pick up.
    expect(readdirSync(directory).filter(name => name.endsWith('.harness-save'))).toEqual([])

    // What runs is still what the host loaded. Only the file moved on.
    const after = await runner.definitionSource('report')
    expect(after).toMatchObject({ changed: true, source: edited })
    expect('revision' in after && after.revision).toBe('revision' in read ? read.revision : '')
    expect(runner.list(1).workflows[0]).toMatchObject({ revision: 'revision' in read ? read.revision : '' })

    // The baseline is what the editor was handed. A file that moved on since is
    // refused, so an edit made outside the app is not lost to one made inside it.
    expect(await runner.saveDefinitionSource('report', 'export default null\n', baseline)).toEqual({ error: 'stale' })
    expect(readFileSync(file, 'utf8')).toBe(edited)

    const fresh = 'baseline' in after ? after.baseline : ''
    expect(await runner.saveDefinitionSource('absent', edited, fresh)).toEqual({ error: 'missing' })
    expect(await runner.saveDefinitionSource('not a name', edited, fresh)).toEqual({ error: 'invalid' })
    expect(await runner.saveDefinitionSource('report', 7, fresh)).toEqual({ error: 'invalid' })
    expect(await runner.saveDefinitionSource('report', edited, 7)).toEqual({ error: 'invalid' })
    expect(await runner.saveDefinitionSource('report', 'x'.repeat(400_001), fresh)).toEqual({ error: 'invalid' })
    expect(readFileSync(file, 'utf8')).toBe(edited)

    const url = new URL('http://127.0.0.1/workflows/definition')
    const post = (input: unknown) => respondWorkflows(runner!, 1, new Request(url, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    }), url)
    expect((await post({ workflow: 'report', source: body, baseline: fresh })).status).toBe(200)
    expect((await post({ workflow: 'report', source: body, baseline: fresh })).status).toBe(409)
    const current = await runner.definitionSource('report')
    const settled = 'baseline' in current ? current.baseline : ''
    expect((await post({ workflow: 'absent', source: body, baseline: settled })).status).toBe(404)
    expect((await post({ workflow: 'not a name', source: body, baseline: settled })).status).toBe(400)
    // A save is a POST, unlike the read that hands the editor its baseline.
    expect((await respondWorkflows(runner, 1, new Request(url), url)).status).toBe(405)
  }
  finally {
    runner?.stop()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('saves a definition from the Definitions page and keeps its source open', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-definition-form-'))
  const file = join(directory, 'report.ts')
  writeFileSync(file, body)
  const state = emptyState()
  state.profiles.set(1, { id: 1, name: 'Profile 1', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })
  let runner: WorkflowRunner | undefined
  try {
    runner = await WorkflowRunner.open(file, join(directory, 'state.sqlite'), () => state)
    const query = new URLSearchParams({ view: 'workspace', profile: '1', page: 'definitions', source: 'report' })
    const read = await runner.definitionSource('report')
    const baseline = 'baseline' in read ? read.baseline : ''
    const open = workflowWorkspace(runner, state, 1, query, undefined, read)
    expect(open.definitionSource).toMatchObject({ editable: true, baseline })

    const save = (values: Record<string, string>) => workflowForm(runner!, 1, new Request('http://127.0.0.1/workflows/action', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'definition', workflow: 'report', ...values }).toString(),
    }), query)

    const saved = await save({ source: body + '// from the page\n', baseline })
    expect(saved.response?.status).toBe(303)
    // The source stays open on the definition that was saved, so the notice is
    // read beside the file it is about.
    expect(saved.response?.headers.get('location')).toContain('source=report')
    expect(saved.response?.headers.get('location')).toContain('notice=definition-saved')
    expect(readFileSync(file, 'utf8')).toBe(body + '// from the page\n')

    const stale = await save({ source: body, baseline })
    expect(stale.response?.headers.get('location')).toContain('notice=definition-stale')
    expect(readFileSync(file, 'utf8')).toBe(body + '// from the page\n')

    const missing = await workflowForm(runner, 1, new Request('http://127.0.0.1/workflows/action', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'definition', workflow: 'absent', source: body, baseline }).toString(),
    }), query)
    expect(missing.response?.headers.get('location')).toContain('notice=definition-missing')

    const page = workflowWorkspace(runner, state, 1, new URLSearchParams({ ...Object.fromEntries(query), notice: 'definition-saved' }),
      undefined, await runner.definitionSource('report'))
    expect(page.message).toBe('Saved to the file on the host.')
    // Saving does not change what runs, so the page says a restart is owed.
    expect(page.definitionSource).toMatchObject({ state: 'changed' })

    // Reloading picks up the edited source without restarting the host process.
    const reloaded = await workflowForm(runner, 1, new Request('http://127.0.0.1/workflows/action', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'reload', workflow: 'report' }).toString(),
    }), query)
    expect(reloaded.response?.status).toBe(303)
    expect(reloaded.response?.headers.get('location')).toContain('notice=definition-reloaded')
    const afterReload = await runner.definitionSource('report')
    expect(afterReload).toMatchObject({ changed: false })
  }
  finally {
    runner?.stop()
    rmSync(directory, { recursive: true, force: true })
  }
})
