import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const sha = (seed: string) => new Bun.CryptoHasher('sha1').update(seed).digest('hex')
type Request = {
  number: number, title: string, state: 'open' | 'closed' | 'merged', author: string, reviewers: string[], labels: string[], body: string
  head: string, base: string, auto: boolean, blocked?: string, canMerge: boolean, method?: string, updated: string
  jobs: { id: number, name: string, status: string, allow_failure?: boolean }[], events: { type: string, body: string }[]
}

/**
 * One GitLab project (`acme/app` on gitlab.com) and one Forgejo repository
 * (`acme/app` on forge.example.test), behind stand-ins for the `glab` and `tea`
 * commands. The scripts written to `bin` pass each API call to this server.
 */
export function fakeForges(bin: string) {
  const make = () => new Map<number, Request>()
  const requests = { gitlab: make(), forgejo: make() }
  const calls: { host: 'gitlab' | 'forgejo', method: string, path: string, query: URLSearchParams, body: any }[] = []
  const site = { requests, calls, add, viewer: 'riley', close: () => server.stop(true),
    /** Makes the change, then answers as if it had failed. */
    loseNext: false, squash: 'default_off', refuse: 0 }
  let job = 100
  function add(host: 'gitlab' | 'forgejo', number: number, values: Partial<Request> = {}) {
    const request: Request = { number, title: 'Change ' + number, state: 'open', author: 'sam', reviewers: [], labels: [], body: 'About **' + number + '**',
      head: sha(host + number), base: sha('base'), auto: false, canMerge: true, updated: new Date(Date.parse('2026-12-01T09:00:00Z') + number * 60_000).toISOString(), jobs: [], events: [], ...values }
    requests[host].set(number, request)
    return request
  }
  const draft = (title: string) => /^(?:draft:|wip:)/iu.test(title)
  const user = (name: string) => ({ id: name.length * 1000 + name.charCodeAt(0), username: name, login: name })
  const patch = '@@ -1,2 +1,2 @@\n one\n-two\n+three'
  const page = (rows: unknown[], query: URLSearchParams, gitlab: boolean) => {
    const size = Number(query.get('per_page') ?? query.get('limit') ?? 20)
    const at = Number(query.get('page') ?? 1)
    const next = at * size < rows.length
    return Response.json(rows.slice((at - 1) * size, at * size), { headers: gitlab ? { 'x-next-page': next ? String(at + 1) : '' }
      : { link: next ? '<https://forge.example.test/?page=' + (at + 1) + '>; rel="next"' : '<https://forge.example.test/>; rel="first"' } })
  }
  const pick = (host: 'gitlab' | 'forgejo') => [...requests[host].values()].sort((a, b) => b.updated.localeCompare(a.updated))
  const active = (row: Request) => row.jobs.some(item => ['running', 'pending'].includes(item.status))

  function gitlab(method: string, path: string, query: URLSearchParams, body: any): Response {
    const shape = (row: Request) => ({ iid: row.number, web_url: 'https://gitlab.com/acme/app/-/merge_requests/' + row.number, title: row.title, description: row.body,
      state: row.state === 'open' ? 'opened' : row.state, draft: draft(row.title), author: user(row.author), reviewers: row.reviewers.map(user), created_at: row.updated, updated_at: row.updated,
      sha: row.head, source_branch: 'change-' + row.number, target_branch: 'main', labels: row.labels, has_conflicts: row.blocked === 'conflict', changes_count: '1', diff_refs: { base_sha: row.base },
      detailed_merge_status: row.blocked ?? (active(row) ? 'ci_still_running' : 'mergeable'), merge_when_pipeline_succeeds: row.auto, user: { can_merge: row.canMerge },
      head_pipeline: row.jobs.length ? { id: 900 + row.number, project_id: 5, status: active(row) ? 'running' : row.jobs.some(item => item.status === 'failed') ? 'failed' : 'success' } : null })
    if (path === 'user') return Response.json(user(site.viewer))
    const job = /^projects\/5\/jobs\/(\d+)\/retry$/u.exec(path)
    if (job) {
      const row = pick('gitlab').find(item => item.jobs.some(entry => entry.id === Number(job[1])))!
      const old = row.jobs.find(entry => entry.id === Number(job[1]))!
      row.jobs = [...row.jobs.filter(entry => entry !== old), { ...old, id: nextJob(), status: 'running' }]
      return Response.json({ id: row.jobs.at(-1)!.id }, { status: 201 })
    }
    const pipeline = /^projects\/5\/pipelines\/(\d+)\/jobs$/u.exec(path)
    if (pipeline) return page(requests.gitlab.get(Number(pipeline[1]) - 900)!.jobs.map(item => ({ ...item, stage: 'test', web_url: 'https://gitlab.com/acme/app/-/jobs/' + item.id })), query, true)
    const [, name, rest = ''] = /^projects\/([^/]+)(?:\/(.*))?$/u.exec(path) ?? []
    if (decodeURIComponent(name ?? '') !== 'acme/app') return Response.json({ message: '404 Project Not Found' }, { status: 404 })
    if (!rest) return Response.json({ merge_method: 'merge', squash_option: site.squash, permissions: { project_access: { access_level: 40 } } })
    if (rest === 'merge_requests') return page(pick('gitlab').filter(row => (query.get('state') === 'all' || shape(row).state === query.get('state'))
      && (!query.get('author_username') || row.author === query.get('author_username')) && (!query.get('reviewer_username') || row.reviewers.includes(query.get('reviewer_username')!))
      && (!query.get('wip') || draft(row.title) === (query.get('wip') === 'yes')) && row.title.toLowerCase().includes((query.get('search') ?? '').toLowerCase())
      && (query.get('labels') ?? '').split(',').filter(Boolean).every(label => row.labels.includes(label))).map(shape), query, true)
    const [, number, part = ''] = /^merge_requests\/(\d+)(?:\/(.*))?$/u.exec(rest) ?? []
    const row = requests.gitlab.get(Number(number))
    if (!row) return Response.json({ message: '404 Not found' }, { status: 404 })
    if (part === 'approvals') return Response.json({ approvals_left: 0, approved_by: [{ user: user('sam') }] })
    if (part === 'notes') return page([{ body: 'added 1 commit\n\n<ul><li>x</li></ul>', system: true, author: user(row.author), created_at: row.updated },
      { body: 'Looks *fine*', system: false, author: user('riley'), created_at: row.updated }], query, true)
    if (part === 'diffs') return page([{ old_path: 'a.txt', new_path: 'a.txt', diff: patch }, { old_path: 'gone.txt', new_path: 'gone.txt', diff: '', deleted_file: true }], query, true)
    if (part === 'merge') {
      if (body.sha !== row.head) return Response.json({ message: 'SHA does not match HEAD of source branch' }, { status: 409 })
      if (body.auto_merge) row.auto = true
      else {
        row.state = 'merged'
        row.method = body.squash ? 'squash' : 'merge'
      }
    }
    else if (part === 'cancel_merge_when_pipeline_succeeds') row.auto = false
    else if (method === 'PUT') {
      if (body.state_event) row.state = body.state_event === 'close' ? 'closed' : 'open'
      if (body.title) row.title = body.title
    }
    return Response.json(shape(row), { status: method === 'POST' ? 201 : 200 })
  }

  function forgejo(method: string, path: string, query: URLSearchParams, body: any): Response {
    const shape = (row: Request) => ({ number: row.number, html_url: 'https://forge.example.test/acme/app/pulls/' + row.number, title: row.title, body: row.body, state: row.state === 'open' ? 'open' : 'closed',
      draft: draft(row.title), merged: row.state === 'merged', mergeable: row.state === 'open' && !row.blocked, user: user(row.author), requested_reviewers: row.reviewers.map(user),
      head: { sha: row.head, ref: 'change-' + row.number }, base: { sha: row.base, ref: 'main' }, labels: row.labels.map(name => ({ name, color: 'ff0000' })),
      created_at: row.updated, updated_at: row.updated, additions: 1, deletions: 1, changed_files: 1 })
    if (path === 'user') return Response.json(user(site.viewer))
    if (path === 'repos/acme/app') return Response.json({ permissions: { push: true }, allow_merge_commits: true, allow_squash_merge: true, allow_rebase: false, default_delete_branch_after_merge: true })
    const rest = path.replace('repos/acme/app/', '')
    if (rest === 'pulls') return page(pick('forgejo').filter(row => query.get('state') === 'all' || shape(row).state === query.get('state')).map(shape), query, false)
    if (rest === 'issues') return page(pick('forgejo').filter(row => row.title.toLowerCase().includes((query.get('q') ?? '').toLowerCase()) && (!query.get('created_by') || row.author === query.get('created_by'))
      && (query.get('state') === 'all' || shape(row).state === query.get('state'))).map(row => ({ number: row.number, title: row.title, state: shape(row).state, user: user(row.author), created_at: row.updated, updated_at: row.updated,
      html_url: 'https://forge.example.test/acme/app/issues/' + row.number, pull_request: { merged: row.state === 'merged', draft: draft(row.title) } })), query, false)
    const status = /^commits\/([0-9a-f]{40})\/status$/u.exec(rest)
    if (status) return Response.json({ statuses: pick('forgejo').find(row => row.head === status[1])!.jobs.map(item => ({ id: item.id, context: item.name, status: item.status, target_url: 'https://ci.example.test/' + item.id })) })
    const [, kind, number, part = ''] = /^(pulls|issues)\/(\d+)(?:\/(.*)|\.diff)?$/u.exec(rest) ?? []
    const row = requests.forgejo.get(Number(number))
    if (!row || !kind) return Response.json({ message: 'not found' }, { status: 404 })
    if (rest.endsWith('.diff')) return new Response('diff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n' + patch + '\ndiff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\n--- "a/caf\\303\\251.txt"\n+++ "b/caf\\303\\251.txt"\n' + patch + '\n')
    if (part === 'files') return page([{ filename: 'a.txt', status: 'changed', additions: 1, deletions: 1 }, { filename: 'café.txt', status: 'changed', additions: 1, deletions: 1 }], query, false)
    if (part === 'reviews') return Response.json([{ user: user('sam'), state: 'APPROVED' }, { user: user('kim'), state: 'APPROVED' }, { user: user('kim'), state: 'REQUEST_CHANGES' }])
    if (part === 'timeline') return page([null, { type: 'comment', body: 'Please **check**', user: user('kim'), created_at: row.updated }, ...row.events.map(event => ({ ...event, user: user('riley'), created_at: row.updated }))], query, false)
    if (part === 'merge') {
      if (method === 'DELETE') {
        row.auto = false
        row.events.push({ type: 'pull_cancel_scheduled_merge', body: '' })
        return new Response(null, { status: 204 })
      }
      if (body.head_commit_id !== row.head) return Response.json({ message: 'head out of date' }, { status: 409 })
      if (body.merge_when_checks_succeed) row.events.push({ type: 'pull_scheduled_merge', body: '' })
      else {
        row.state = 'merged'
        row.method = body.Do
      }
      return new Response(null, { status: body.merge_when_checks_succeed ? 201 : 200 })
    }
    if (method === 'PATCH') {
      if (body.state) row.state = body.state
      if (body.title) row.title = body.title
      return Response.json(shape(row), { status: 201 })
    }
    return Response.json(shape(row))
  }
  const nextJob = () => ++job

  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const url = new URL(request.url)
    const [, host, path] = /^\/(gitlab|forgejo)\/(?:.*\/api\/v1\/)?(.*)$/u.exec(url.pathname) as unknown as [string, 'gitlab' | 'forgejo', string]
    const raw = await request.text()
    const body = raw ? JSON.parse(raw) : undefined
    calls.push({ host, method: request.method, path, query: url.searchParams, body })
    const writing = request.method !== 'GET'
    if (writing && site.refuse) return Response.json({ message: 'no' }, { status: site.refuse })
    const response = (host === 'gitlab' ? gitlab : forgejo)(request.method, path, url.searchParams, body)
    if (writing && site.loseNext) {
      site.loseNext = false
      return Response.json({}, { status: 502 })
    }
    return response
  } })
  const base = 'http://127.0.0.1:' + server.port
  mkdirSync(bin, { recursive: true })
  const command = (name: string, script: string) => {
    writeFileSync(join(bin, name), '#!/bin/sh\n' + script)
    chmodSync(join(bin, name), 0o755)
  }
  command('glab', `[ "$1" = api ] || exit 1
endpoint="$2"; shift 2; method=GET; data=''
while [ $# -gt 0 ]; do case "$1" in --method) method="$2"; shift;; --input) data='--data-binary @-';; esac; shift; done
exec curl -s -i -g -X "$method" $data "${base}/gitlab/$endpoint"
`)
  // Linux cannot open a socket by path, and Bun's child stderr is one, so curl must not write to /dev/stderr.
  command('tea', `if [ "$1" = login ]; then echo '[{"name":"fixture","url":"https://forge.example.test","ssh_host":"forge.example.test","default":"true"}]'; exit 0; fi
method=GET; data=''; url=''
while [ $# -gt 0 ]; do case "$1" in --method) method="$2"; shift;; --login|--repo) shift;; --data) data='--data-binary @-'; shift;; https://*) url="$1";; esac; shift; done
headers=$(mktemp) || exit 1
curl -s -g -D "$headers" -X "$method" $data "${base}/forgejo/\${url#https://}"; code=$?
cat "$headers" >&2; rm -f "$headers"; exit $code
`)
  return site
}
