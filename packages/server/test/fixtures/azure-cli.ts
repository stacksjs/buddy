import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function fixtureAzureCli(bin: string, directory: string) {
  const azureFailure = join(directory, 'azure-unavailable')
  const historyFailure = join(directory, 'history-unavailable')
  const commentState = join(directory, 'azure-comments.json')
  const commentResponseFailure = join(directory, 'azure-comment-response-lost')
  const commentDenied = join(directory, 'azure-comment-denied')
  const itemState = join(directory, 'azure-work-item.json')
  const itemDenied = join(directory, 'azure-item-denied')
  const itemRace = join(directory, 'azure-item-race')
  const itemResponseFailure = join(directory, 'azure-item-response-lost')
  const createdState = join(directory, 'azure-created-items.json')
  const createResponseFailure = join(directory, 'azure-create-response-lost')
  const createDenied = join(directory, 'azure-create-denied')
  const viewerState = join(directory, 'azure-viewer')
  writeFileSync(join(bin, 'az'), `#!${process.execPath}
import { existsSync, readFileSync } from 'node:fs'
const argv = process.argv.slice(2)
const opt = flag => argv[argv.indexOf(flag) + 1]
const output = data => process.stdout.write(JSON.stringify(data))
const fail = () => process.exit(1)
if (argv[0] === 'account' && argv[1] === 'get-access-token') {
  if (opt('--resource') !== '499b84ac-1321-427f-aa17-267ca6975798') fail()
  output({ accessToken: 'fixture-entra-token' })
  process.exit(0)
}
if (existsSync(${JSON.stringify(azureFailure)}) || opt('--organization') !== 'https://dev.azure.com/atlas'
  || opt('--detect') !== 'false' || process.env.AZURE_EXTENSION_USE_DYNAMIC_INSTALL !== 'no') fail()
const postedFile = ${JSON.stringify(commentState)}
const createdFile = ${JSON.stringify(createdState)}
const createdItems = () => existsSync(createdFile) ? JSON.parse(readFileSync(createdFile, 'utf8')) : []
const postedComments = () => existsSync(postedFile) ? JSON.parse(readFileSync(postedFile, 'utf8')) : []
const pullProject = '12345678-abcd-1111-aaaa-123456789000'
const pullRepo = '12345678-abcd-2222-bbbb-123456789000'
const workItem = (id, project = 'Field Notes') => ({ id, relations: [{ rel: 'ArtifactLink',
  url: 'vstfs:///Git/PullRequestId/' + encodeURIComponent(pullProject + '/' + pullRepo + '/14') }], fields: {
  'System.TeamProject': project, 'System.Title': id === 42 ? 'Restore field notes' : 'Archive the map',
  'System.State': id === 42 ? 'Doing' : 'Shipped', 'System.CreatedDate': '2026-11-01T00:00:00Z',
  'System.ChangedDate': '2026-11-20T00:00:00Z', 'System.CreatedBy': { displayName: 'Fixture Reporter' },
  'System.AssignedTo': { uniqueName: 'reviewer@example.test' }, 'System.Description': '<div>Restored &amp; ready</div><p>Keep the draft.</p>',
  'System.CommentCount': id === 42 ? 2 + postedComments().length : 0, 'System.Tags': 'Mobile; Offline',
} })
if (argv[0] === 'boards' && argv.slice(1, 3).join(' ') === 'work-item show') {
  const id = Number(opt('--id'))
  const item = createdItems().find(item => item.id === id) ?? workItem(id, id === 99 ? 'Other Project' : 'Field Notes')
  const persisted = ${JSON.stringify(itemState)}
  const edited = id === 42 && existsSync(persisted) ? JSON.parse(readFileSync(persisted, 'utf8')) : null
  output(edited ? { ...item, ...edited, fields: { ...item.fields, ...edited.fields } } : item)
} else if (argv[0] === 'repos' && argv.slice(1, 3).join(' ') === 'pr show' && opt('--id') === '14') {
  output({ pullRequestId: 14, title: 'Preserve the field draft', status: 'completed',
    repository: { name: 'Notebook', id: pullRepo, project: { name: 'Field Notes', id: pullProject } } })
} else if (argv[0] === 'devops' && opt('--route-parameters') === 'project=Field Notes') {
  const resource = opt('--resource')
  switch (resource) {
    case 'workitemtypes': output({ value: [{ states: [{ name: 'Shipped', category: 'Completed' }] }] }); break
    case 'wiql': {
      const { query } = JSON.parse(readFileSync(opt('--in-file'), 'utf8'))
      if (!query.includes("[System.TeamProject] = 'Field Notes'") || !argv.some(value => value.startsWith('$top='))) fail()
      output({ workItems: [{ id: query.includes("[System.State] IN ('Shipped')") ? 43 : 42 }] })
      break
    }
    case 'workitemsbatch': {
      const { ids } = JSON.parse(readFileSync(opt('--in-file'), 'utf8'))
      output({ value: ids.map(id => createdItems().find(item => item.id === id) ?? workItem(id)) })
      break
    }
    case 'updates': {
      if (!argv.includes('id=42')) fail()
      const update = (id, changed, fields) => ({ id, workItemId: 42,
        revisedBy: { displayName: 'Fixture Editor' }, revisedDate: '9999-01-01T00:00:00Z',
        fields: { 'System.ChangedDate': { newValue: changed }, ...fields },
      })
      if (argv.includes('$skip=100')) {
        if (existsSync(${JSON.stringify(historyFailure)})) fail()
        output({ value: [
          update(101, '2026-11-20T14:00:00Z', {
            'System.State': { oldValue: 'Doing', newValue: 'Shipped' },
            'System.Title': { oldValue: 'Field draft', newValue: 'Restore field notes' },
          }),
          update(102, '2026-11-20T14:10:00Z', {
            'System.State': { oldValue: 'Shipped', newValue: 'Doing' },
            'System.Tags': { oldValue: 'Draft; Offline', newValue: 'Mobile; Offline' },
            'System.AssignedTo': { oldValue: { displayName: 'Sam', uniqueName: 'sam@example.test' },
              newValue: { displayName: 'Riley', uniqueName: 'reviewer@example.test' } },
          }),
          { ...update(103, '2026-11-21T00:00:00Z', {
            'System.Title': { oldValue: 'Field draft', newValue: 'Other project event' },
          }), workItemId: 99 },
        ] })
      } else {
        output({ value: Array.from({ length: 100 }, (_, index) => update(index + 1, '2026-11-19T00:00:00Z',
          index === 1 ? { 'System.State': { oldValue: 'New', newValue: 'Doing' } } : {})) })
      }
      break
    }
    case 'comments': {
      if (!argv.includes('workItemId=42')) fail()
      const posted = postedComments()
      const older = argv.includes('continuationToken=next-42')
      if (posted.length && existsSync(${JSON.stringify(commentResponseFailure)})) fail()
      output({ continuationToken: older ? null : 'next-42', comments: [...(older ? [] : posted), {
        id: older ? 1 : 2, workItemId: 42, text: older ? '<p>Earlier board note.</p>' : '<p>Latest board note.</p>',
        createdDate: older ? '2026-11-18T00:00:00Z' : '2026-11-20T00:00:00Z', createdBy: { displayName: 'Fixture Reviewer' },
      }] })
      break
    }
    default: fail()
  }
} else fail()
`, { mode: 0o700 })
  return { createdState, createResponseFailure, createDenied, azureFailure, historyFailure, commentState, commentResponseFailure, commentDenied, viewerState, itemState, itemDenied, itemRace, itemResponseFailure }
}

export function fixtureAzureCommentRequests(fixture: ReturnType<typeof fixtureAzureCli>, usePat = false) {
  const before = globalThis.fetch
  const pat = process.env.AZURE_DEVOPS_EXT_PAT
  if (usePat) process.env.AZURE_DEVOPS_EXT_PAT = 'fixture-personal-token'
  else delete process.env.AZURE_DEVOPS_EXT_PAT
  const authorization = usePat ? 'Basic ' + Buffer.from(':fixture-personal-token').toString('base64') : 'Bearer fixture-entra-token'
  const request: typeof fetch = Object.assign(async (input: URL | string | Request, init?: RequestInit) => {
    const address = new URL(input instanceof Request ? input.url : input)
    if (address.origin !== 'https://dev.azure.com' || !address.pathname.startsWith('/atlas/'))
      return before(input, init)
    if (new Headers(init?.headers).get('authorization') !== authorization) return new Response(null, { status: 401 })
    const viewer = existsSync(fixture.viewerState) ? readFileSync(fixture.viewerState, 'utf8') : '89001234-abcd-1111-aaaa-123456789000'
    if (address.pathname === '/atlas/_apis/connectionData') {
      if (address.searchParams.get('api-version') !== '7.1-preview.1') return new Response(null, { status: 400 })
      return Response.json({ authorizedUser: { id: viewer, isActive: Boolean(viewer) } })
    }
    const created = existsSync(fixture.createdState) ? JSON.parse(readFileSync(fixture.createdState, 'utf8')) : []
    const wit = '/atlas/Field%20Notes/_apis/wit/'
    if (address.pathname === '/atlas/_apis/projects/Field%20Notes')
      return Response.json({ id: '12345678-abcd-1111-aaaa-123456789000', name: 'Field Notes', state: 'wellFormed' })
    if (address.pathname === wit + 'workitemtypes')
      return Response.json({ value: [{ name: 'Task' }, { name: 'Bug' }, { name: 'Issue', isDisabled: false }] })
    if (address.pathname === wit + 'workitems/$Issue') {
      if (init?.method !== 'POST' || new Headers(init.headers).get('content-type') !== 'application/json-patch+json')
        return new Response(null, { status: 400 })
      if (existsSync(fixture.createDenied)) return new Response(null, { status: 403 })
      const patch = new Map<string, string>(JSON.parse(String(init.body)).map((entry: { path: string, value: string }) => [entry.path, entry.value]))
      const title = patch.get('/fields/System.Title')
      const description = patch.get('/fields/System.Description')
      if (!title || !description?.startsWith('<!-- harness:issue-create:') || patch.get('/multilineFieldsFormat/System.Description') !== 'Markdown')
        return new Response(null, { status: 400 })
      const item = { id: 70 + created.length, rev: 1, fields: { 'System.Title': title, 'System.TeamProject': 'Field Notes',
        'System.WorkItemType': 'Issue', 'System.State': 'Doing', 'System.CreatedBy': { id: viewer, displayName: 'Fixture Reporter' },
        'System.Description': description, 'System.Tags': patch.get('/fields/System.Tags'),
        'System.AssignedTo': patch.has('/fields/System.AssignedTo') ? { uniqueName: patch.get('/fields/System.AssignedTo') } : undefined,
      }, multilineFieldsFormat: { 'System.Description': 'Markdown' } }
      if (address.searchParams.get('validateOnly') === 'true') return Response.json(item)
      writeFileSync(fixture.createdState, JSON.stringify([...created, item]))
      if (existsSync(fixture.createResponseFailure)) throw new Error('Fixture lost the create response.')
      return Response.json(item)
    }
    if (address.pathname === wit + 'wiql') {
      if (existsSync(fixture.createResponseFailure)) throw new Error('The recovery query is temporarily unavailable.')
      const { query } = JSON.parse(String(init?.body))
      if (!query.includes("[System.TeamProject] = 'Field Notes'") || !query.includes('[System.CreatedBy] = @Me')) return new Response(null, { status: 400 })
      return Response.json({ workItems: created.filter((item: { fields: Record<string, unknown> }) =>
        (item.fields['System.CreatedBy'] as { id: string }).id === viewer
        && query.includes("'" + String(item.fields['System.Title']).replaceAll("'", "''") + "'"))
        .map((item: { id: number }) => ({ id: item.id })) })
    }
    if (address.pathname === wit + 'workitemsbatch') {
      const { ids } = JSON.parse(String(init?.body))
      return Response.json({ value: created.filter((item: { id: number }) => ids.includes(item.id)) })
    }
    if (address.pathname.startsWith(wit + 'workitems/')) {
      const id = Number(address.pathname.slice((wit + 'workitems/').length))
      const item = created.find((candidate: { id: number }) => candidate.id === id)
      if (item) {
        if (init?.method === 'PATCH' && address.searchParams.get('validateOnly') !== 'true') {
          const [guard, update] = JSON.parse(String(init.body))
          if (guard?.value !== item.rev || update?.path !== '/fields/System.Description') return new Response(null, { status: 400 })
          item.rev++
          item.fields['System.Description'] = update.value
          writeFileSync(fixture.createdState, JSON.stringify(created))
        }
        return Response.json(item)
      }
    }
    const teamRoute = '/atlas/_apis/projects/Field%20Notes/teams'
    const teamIds = ['12345678-abcd-1111-aaaa-123456789000', '12345678-abcd-2222-bbbb-123456789000']
    if (address.pathname === teamRoute) {
      if (address.searchParams.get('$top') !== '11') return new Response(null, { status: 400 })
      return Response.json({ value: teamIds.map(id => ({ id })) })
    }
    if (teamIds.some(id => address.pathname === teamRoute + '/' + id + '/members')) {
      if (address.searchParams.get('$top') !== '101') return new Response(null, { status: 400 })
      if (address.pathname.includes(teamIds[1])) return new Response(null, { status: 503 })
      return Response.json({ value: [
        { uniqueName: 'reviewer@example.test', displayName: 'Original reviewer' },
        { uniqueName: 'mobile@example.test', displayName: 'Mobile reviewer' },
        { uniqueName: 'MOBILE@example.test', displayName: 'Duplicate reviewer' },
        { uniqueName: 'groups@example.test', displayName: 'Team group', isContainer: true },
        { principalName: 'inactive@example.test', displayName: 'Inactive reviewer', inactive: true },
        { principalName: 'alternate@example.test', displayName: 'Alternate reviewer' },
      ].map(identity => ({ identity })) })
    }
    if (address.pathname === '/atlas/Field%20Notes/_apis/wit/tags') {
      if (address.searchParams.get('api-version') !== '7.1') return new Response(null, { status: 400 })
      return Response.json({ value: ['Mobile', 'Offline', 'Field Review', 'Release Notes', 'field review',
        ...Array.from({ length: 51 }, (_, index) => 'Catalog ' + index)].map(name => ({ name })) })
    }
    if (address.pathname === '/atlas/Field%20Notes/_apis/wit/workitemtypes/Bug/states'
      || address.pathname === '/atlas/Field%20Notes/_apis/wit/workitemtypes/Issue/states') {
      if (address.searchParams.get('api-version') !== '7.1') return new Response(null, { status: 400 })
      const bug = address.pathname.includes('/Bug/')
      return Response.json({ value: [
        { name: 'Doing', category: 'InProgress' }, { name: 'Shipped', category: 'Completed' },
        { name: bug ? 'Needs follow-up' : 'Queued', category: 'Proposed' },
        { name: 'Waiting for approval', category: 'Proposed' },
      ] })
    }
    if (address.pathname === '/atlas/Field%20Notes/_apis/wit/workitems/42') {
      if (address.searchParams.get('api-version') !== '7.1') return new Response(null, { status: 400 })
      const current = existsSync(fixture.itemState) ? JSON.parse(readFileSync(fixture.itemState, 'utf8')) : {
        rev: 100, id: 42, fields: { 'System.Title': 'Restore field notes', 'System.TeamProject': 'Field Notes',
          'System.WorkItemType': 'Issue', 'System.State': 'Doing', 'System.Tags': 'Mobile; Offline', 'System.AssignedTo': { uniqueName: 'reviewer@example.test' }, 'System.Description': '<div>Restored &amp; ready</div><p>Keep the draft.</p>' },
      }
      if (init?.method !== 'PATCH') {
        if (existsSync(fixture.itemResponseFailure)) {
          const revisionBeforeLoss = Number(readFileSync(fixture.itemResponseFailure, 'utf8')) || 102
          if (current.rev > revisionBeforeLoss) throw new Error('Read unavailable after lost reply.')
        }
        return Response.json(current)
      }
      if (existsSync(fixture.itemDenied)) return new Response(null, { status: 403 })
      if (new Headers(init.headers).get('content-type') !== 'application/json-patch+json') return new Response(null, { status: 400 })
      const [guard, update, ...extra] = JSON.parse(String(init.body))
      const allowed = ['/fields/System.Title', '/fields/System.Description', '/fields/Microsoft.VSTS.TCM.ReproSteps', '/fields/System.State', '/fields/System.Tags', '/fields/System.AssignedTo']
      if (extra.length || guard.op !== 'test' || guard.path !== '/rev' || update.op !== 'add' || !allowed.includes(update.path))
        return new Response(null, { status: 400 })
      if (update.path === '/fields/System.State') {
        const choices = ['Doing', 'Shipped', current.fields['System.WorkItemType'] === 'Bug' ? 'Needs follow-up' : 'Queued']
        if (!choices.includes(update.value)) return new Response(null, { status: 400 })
      }
      if (address.searchParams.get('validateOnly') === 'true') return guard.value === current.rev ? Response.json(current) : new Response(null, { status: 400 })
      if (existsSync(fixture.itemRace) && current.rev === 100) {
        current.rev++
        current.fields['System.Title'] = 'Changed while saving'
        writeFileSync(fixture.itemState, JSON.stringify(current))
      }
      if (guard.value !== current.rev) return new Response(null, { status: 400 })
      if (update.path === '/fields/System.AssignedTo') {
        if (!['', 'reviewer@example.test', 'mobile@example.test', 'alternate@example.test'].includes(update.value))
          return new Response(null, { status: 400 })
        if (update.value) current.fields['System.AssignedTo'] = { uniqueName: update.value }
        else delete current.fields['System.AssignedTo']
      }
      else current.fields[update.path.slice('/fields/'.length)] = update.value
      current.rev++
      writeFileSync(fixture.itemState, JSON.stringify(current))
      if (existsSync(fixture.itemResponseFailure)) throw new Error('Fixture connection closed after saving the work item.')
      return Response.json(current)
    }
    if (address.pathname !== '/atlas/Field%20Notes/_apis/wit/workItems/42/comments'
      || address.searchParams.get('api-version') !== '7.1-preview.4') return new Response(null, { status: 404 })
    const comments = existsSync(fixture.commentState) ? JSON.parse(readFileSync(fixture.commentState, 'utf8')) : []
    if (init?.method === 'POST') {
      if (existsSync(fixture.commentDenied)) return new Response(null, { status: 403 })
      if (address.searchParams.get('format') !== 'markdown') return new Response(null, { status: 400 })
      const { text } = JSON.parse(String(init.body))
      const comment = { id: comments.length + 3, workItemId: 42, text, format: 'markdown',
        createdDate: '2026-11-27T18:00:00Z', createdBy: { id: viewer, displayName: 'Fixture Reviewer' } }
      writeFileSync(fixture.commentState, JSON.stringify([comment, ...comments]))
      if (!existsSync(fixture.commentResponseFailure)) return Response.json(comment, { status: 201 })
    }
    if (existsSync(fixture.commentResponseFailure)) throw new Error('Fixture connection closed after persisting the comment.')
    return Response.json({ comments })
  }, { preconnect: before.preconnect })
  globalThis.fetch = request
  return () => {
    globalThis.fetch = before
    if (pat !== undefined) process.env.AZURE_DEVOPS_EXT_PAT = pat
    else delete process.env.AZURE_DEVOPS_EXT_PAT
  }
}
