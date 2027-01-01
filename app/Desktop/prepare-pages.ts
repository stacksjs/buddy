import type { Command, InternalCommand } from '@buddy/contract'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { derivedId } from '@buddy/engine'
import { appRoot, dataRoot } from '@buddy/server/app-root'
import { collectPreparedPages, pageStateDirectory } from '@buddy/server/prepared-pages'
import { serve } from '@buddy/server'
import { savePersistedMemos } from '@stacksjs/stx/build-views'

/**
 * Compile Buddy's pages while the app is built.
 *
 *   <the app's runtime> packages/server/bundle/prepare-pages.js <output folder>
 *
 * `scripts/stage-desktop-app.ts` runs it in the staged app, on the runtime the
 * app ships with: stx uses a compiled page only with the versions that made it.
 * It opens each page of a new install, then a thread with messages. One page serves them all.
 */
const output = process.argv[2]
if (!output) throw new Error('Name the folder to write the pages to.')

/** Each address, and the view it shows. */
const pages = {
  '/': 'buddy',
  '/inbox': 'buddy-inbox',
  '/threads': 'buddy-threads',
  '/issues': 'buddy-issues',
  '/pull-requests': 'buddy-pull-requests',
  '/tools': 'buddy-tools',
  '/usage': 'buddy-usage',
  '/buddies': 'buddy-buddies',
  '/settings/about/licenses': 'buddy-licenses',
}
const database = join(dataRoot(), 'database')
mkdirSync(database, { recursive: true })
copyFileSync(join(appRoot, 'database/template.sqlite'), join(database, 'stacks.sqlite'))
const host = await serve({ port: 0, databasePath: join(database, 'stacks.sqlite') })
const dispatch = (id: string, command: Command) => host.engine.dispatch({ id, at: Date.now(), command })
/** What an agent would report. No agent runs here. */
const record = (id: string, command: InternalCommand) => host.engine.dispatchInternal({ id, at: Date.now(), command })
const open = async (page: string): Promise<void> => {
  const response = await fetch(`http://127.0.0.1:${host.server.port}${page}`)
  if (!response.ok) throw new Error(`${page} answered ${response.status}: ${(await response.text()).slice(0, 500)}`)
  await response.arrayBuffer()
}

for (const page of Object.keys(pages)) await open(page)
// The sidebar's profiles and threads bring styles of their own.
for (const name of ['One', 'Two']) await dispatch(name, { type: 'profile.create', name })
await dispatch('folder', { type: 'workspace.add', profileId: derivedId('One'), path: dataRoot() })
await dispatch('trust', { type: 'workspace.trust', workspaceId: derivedId('folder'), trusted: true })
await dispatch('thread', { type: 'session.create', workspaceId: derivedId('folder'), driverKind: 'claude' })
await open(`/s/${derivedId('thread')}`)
// A conversation's rows have expressions of their own: one turn that is done, and one at work.
// It is recorded in full first, since the server keeps a page it has shown.
await dispatch('conversation', { type: 'session.create', workspaceId: derivedId('folder'), driverKind: 'claude' })
const sessionId = derivedId('conversation')
for (const turnId of [1, 2]) {
  await dispatch(`message-${turnId}`, { type: 'session.turn.start', sessionId, text: 'Hello' })
  await record(`answer-${turnId}`, { type: 'thread.message.assistant.delta', sessionId, turnId, text: 'Hello' })
  for (const [callId, ok] of [['call-ok', true], ['call-failed', false], ['call-running', null]] as const) {
    await record(`${callId}-${turnId}`, { type: 'thread.tool.call.begin', sessionId, turnId, callId: `${callId}-${turnId}`, toolName: 'Read', args: { file_path: 'README.md' } })
    if (ok !== null) await record(`${callId}-end-${turnId}`, { type: 'thread.tool.call.end', sessionId, turnId, callId: `${callId}-${turnId}`, ok })
  }
  if (turnId === 1) await record('done', { type: 'thread.turn.complete', sessionId, turnId, tokensIn: 1, tokensOut: 1, cost: 0 })
}
await open(`/s/${sessionId}`)
await open(`/?profile=${derivedId('One')}`)
host.stop()
savePersistedMemos()

const compiled = collectPreparedPages(pageStateDirectory(dataRoot()), output)
// stx renders a page it cannot compile in full, which works and is slow.
const slow = Object.values(pages).filter(view => !compiled.some(plan => plan.includes(`${view}.stx"`)))
if (slow.length) throw new Error(`stx could not compile ${slow.join(', ')}. Render them with \`debug: true\` to see why.`)
process.exit(0)
