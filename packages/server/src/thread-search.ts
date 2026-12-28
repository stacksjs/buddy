import type { RepositoryPullRequest } from '@harness/contract'
import type { HarnessState, SessionState } from '@harness/engine'
import type { ThreadSearchUsage } from './thread-search-history'
import type { WeightedSearchField } from './thread-search-quality'
import { assistantPromptText, samePullRequestIdentity, threadDisplayTitle } from '@harness/contract'
import { basename } from 'node:path'
import { parsePullRequest } from './prompt-links'
import { THREAD_SEARCH_PICK_WINDOW_MS, threadSearchDecay } from './thread-search-history'
import { foldMessageMatchText, foldSearchQuery, matchSearchFields, MESSAGE_PREFIX, prepareMessageMatcher } from './thread-search-quality'

interface SearchPart { text: string, matched?: true }

interface ThreadSearchDetail {
  label: 'You' | 'Agent' | 'Branch' | 'Pull request'
  parts: SearchPart[]
}

export interface ThreadSearchMatch {
  id: number
  title: string
  project: string
  titleParts?: SearchPart[]
  pullRequest?: string
  excerpt?: string
  detail?: ThreadSearchDetail
  turnId?: number
}

const RESULT_LIMIT = 24
const PALETTE_THREAD_LIMIT = 20
const PALETTE_MESSAGE_LIMIT = 10
const RECENT_THREAD_LIMIT = 12
const MENTION_LIMIT = 5
const PR_TITLE_LIMIT = 3
const searchableVariants = /[‘’]|\p{Script=Latin}\p{M}+|(?=[\u0080-\uFFFF])\p{Script=Latin}/gu

function foldSearchText(text: string, removed?: Array<[offset: number, length: number]>): string {
  if (!/[\u0080-\uFFFF]/.test(text)) return text
  return text.replace(searchableVariants, (match, offset: number) => {
    const folded = match === '‘' || match === '’' ? "'" : match.normalize('NFD').replace(/\p{M}/gu, '')
    const length = match.length - folded.length
    if (length > 0) removed?.push([offset + folded.length, length])
    return folded
  })
}

export function threadSearchPickQuery(query: string): string {
  const cut = foldSearchText(query.trim()).toLowerCase().replace(/\s+/g, ' ').slice(0, 32)
  return (/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut).trim()
}

function threadSearchRank(session: SessionState, usage: ThreadSearchUsage | undefined, query: string, now: number) {
  let exact = 0
  let prefix = 0
  for (const pick of usage?.picks ?? []) {
    if (now - pick.at > THREAD_SEARCH_PICK_WINDOW_MS) continue
    if (pick.query === query) exact = Math.max(exact, pick.at)
    else if (query.length >= 3 && pick.query.startsWith(query)) prefix = Math.max(prefix, pick.at)
  }
  const recency = session.lastActivityAt === undefined ? 0 : threadSearchDecay(now - session.lastActivityAt)
  const opens = usage ? usage.score * threadSearchDecay(now - usage.openedAt) : 0
  return { exact, prefix, score: Math.min(2.5, 1 + recency + 0.5 * Math.log2(1 + opens)) }
}

function originalSearchOffset(offset: number, removed: ReadonlyArray<[number, number]>): number {
  // A decomposed accent occupies space in the original text but may be
  // absent from searchable text. Include it in the original character's range.
  for (const [at, length] of removed) {
    if (at > offset) break
    offset += length
  }
  return offset
}

function searchParts(text: string, ranges: Array<[number, number]>, removed: ReadonlyArray<[number, number]>): SearchPart[] {
  const parts: SearchPart[] = []
  let cursor = 0
  for (const [from, to] of ranges.sort(([left], [right]) => left - right)) {
    const start = originalSearchOffset(from, removed)
    const end = originalSearchOffset(to, removed)
    if (end <= cursor) continue
    const last = parts.at(-1)
    if (start <= cursor && last?.matched) {
      last.text += text.slice(cursor, end)
    }
    else {
      if (start > cursor) parts.push({ text: text.slice(cursor, start) })
      parts.push({ text: text.slice(start, end), matched: true })
    }
    cursor = end
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor) })
  return parts
}

function searchDetail(text: string, patterns: RegExp[], label: ThreadSearchDetail['label']): ThreadSearchDetail {
  const removed: Array<[number, number]> = []
  const folded = foldSearchText(text, removed)
  const ranges: Array<[number, number]> = []
  for (const pattern of patterns) {
    for (const hit of folded.matchAll(new RegExp(pattern.source, 'giu')))
      ranges.push([hit.index, hit.index + hit[0].length])
  }
  return { label, parts: searchParts(text, ranges, removed) }
}

function metadataParts(text: string, ranges: ReadonlyArray<{ start: number, end: number }>): SearchPart[] {
  const removed: Array<[number, number]> = []
  foldSearchText(text, removed)
  return searchParts(text, ranges.map(({ start, end }) => [start, end]), removed)
}

function messageExcerpt(text: string, matchOffset: number, longestTerm: number): string {
  const removed: Array<[number, number]> = []
  foldSearchText(text, removed)
  const offset = originalSearchOffset(matchOffset, removed)
  const matchEnd = originalSearchOffset(matchOffset + longestTerm, removed)
  const start = Math.max(0, offset - 36)
  const end = Math.min(text.length, Math.max(offset + 100, matchEnd))
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`
}

interface ThreadMessageMatch {
  text: string
  turnId: number
  label: 'You' | 'Agent'
  quality: number
  offset: number
  hits: number
}

const markdownMessageLink = /!?\[([^\]\n]*)\]\([^)\s]*\)/g

function visibleMessageText(text: string): string {
  return text.replace(markdownMessageLink, '$1')
}

export function* threadSearchMessages(session: SessionState) {
  for (let index = session.turns.length - 1; index >= 0; index--) {
    const turn = session.turns[index]!
    if (turn.prompt) yield { text: visibleMessageText(assistantPromptText(turn.prompt)), turnId: turn.id, label: turn.role === 'user' ? 'You' : 'Agent' } as const
    if (turn.response) yield { text: visibleMessageText(turn.response), turnId: turn.id, label: 'Agent' } as const
  }
}

export function foldThreadMessage(text: string): string {
  return foldMessageMatchText(foldSearchText(text))
}

function bestThreadMessage(session: SessionState, match: NonNullable<ReturnType<typeof prepareMessageMatcher>>) {
  let best: ThreadMessageMatch | undefined
  for (const { text, turnId, label } of threadSearchMessages(session)) {
    if (!text) continue
    const hit = match(foldSearchText(text))
    if (!hit || (best && hit.quality < best.quality)) continue
    if (!best || hit.quality > best.quality) {
      best = { text, turnId, label, ...hit, hits: 1 }
    }
    else {
      const hits = best.hits + 1
      if (label === 'You' && best.label === 'Agent') best = { text, turnId, label, ...hit, hits }
      else best.hits = hits
    }
  }
  return best
}

export function threadTitle(session: SessionState): string {
  return threadDisplayTitle(session.navigation?.title, session.turns[0]?.prompt)
}

function searchablePullRequestTitles(session: SessionState) {
  const linked = [...session.linkedPullRequests ?? []].reverse()
  if (session.pullRequest) linked.push(session.pullRequest)
  linked.sort((left, right) => (right.titleUpdatedAt ?? 0) - (left.titleUpdatedAt ?? 0))
  const titles: Array<{ pull: RepositoryPullRequest, title: string, field: WeightedSearchField }> = []
  // Older links still match by identity. Limit title matches so a busy
  // triage thread with many linked requests doesn't match nearly every word.
  for (const pull of linked) {
    if (!pull.title || titles.some(entry => samePullRequestIdentity(entry.pull, pull))) continue
    titles.push({ pull, title: pull.title, field: { value: foldSearchText(pull.title), weight: 0.5 } })
    if (titles.length >= PR_TITLE_LIMIT) break
  }
  return titles
}

export function searchThreadMentions(state: HarnessState, profileId: number, query: string, currentSession?: number): ThreadSearchMatch[] {
  const terms = foldSearchText(query.trim().slice(0, 120)).toLowerCase().split(/\s+/u).filter(Boolean)
  if (!state.profiles.has(profileId) || !terms.length) return []
  const exact = terms.join(' ')
  const matches: Array<ThreadSearchMatch & { rank: number, activity: number }> = []
  for (const session of state.sessions.values()) {
    const workspace = state.workspaces.get(session.workspaceId)
    if (workspace?.profileId !== profileId || !workspace.trusted || session.id === currentSession || session.navigation?.archivedAt) continue
    const title = threadTitle(session)
    const foldedTitle = foldSearchText(title).toLowerCase()
    const project = workspace.scratch ? 'No project' : basename(workspace.path) || workspace.path
    const subject = `${foldedTitle} ${foldSearchText(`${project} ${session.branch}`).toLowerCase()}`
    if (!terms.every(term => subject.includes(term))) continue
    const rank = foldedTitle === exact ? 0 : foldedTitle.startsWith(exact) ? 1
      : terms.every(term => foldedTitle.includes(term)) ? 2 : 3
    matches.push({ id: session.id, title, project, rank, activity: session.lastActivityAt ?? 0 })
  }
  return matches.sort((left, right) => left.rank - right.rank || right.activity - left.activity || right.id - left.id)
    .slice(0, MENTION_LIMIT).map(({ id, title, project }) => ({ id, title, project }))
}

export function recentSearchThreads(
  state: HarnessState,
  profileId: number,
  currentSession: number | undefined,
  history: ReadonlyMap<number, ThreadSearchUsage>,
): ThreadSearchMatch[] {
  const recent = []
  for (const session of state.sessions.values()) {
    const workspace = state.workspaces.get(session.workspaceId)
    if (workspace?.profileId !== profileId || session.id === currentSession || session.navigation?.archivedAt) continue
    recent.push({
      session,
      workspace,
      usedAt: Math.max(session.lastActivityAt ?? 0, history.get(session.id)?.openedAt ?? 0),
    })
  }
  return recent.reverse().sort((left, right) => right.usedAt - left.usedAt).slice(0, RECENT_THREAD_LIMIT)
    .map(({ session, workspace }) => ({
      id: session.id,
      title: threadTitle(session),
      project: workspace.scratch ? 'No project' : basename(workspace.path) || workspace.path,
    }))
}

export function searchThreads(
  state: HarnessState,
  profileId: number,
  query: string,
  history?: ReadonlyMap<number, ThreadSearchUsage>,
  now = Date.now(),
  palette = false,
  messageCandidates?: (terms: readonly string[]) => ReadonlySet<number> | undefined,
): ThreadSearchMatch[] {
  const threadLimit = palette ? PALETTE_THREAD_LIMIT : RESULT_LIMIT
  const subject = query.trim().slice(0, 120)
  const terms = foldSearchText(subject).split(/\s+/).filter(Boolean).slice(0, 12)
  if (!state.profiles.has(profileId) || terms.length === 0) return []
  const pullReference = parsePullRequest(subject)
  const pullNumber = pullReference?.number ?? Number(/^(?:(?:pr|pull(?: request)?)\s*)?#?\s*(\d+)$/iu.exec(subject)?.[1])
  const pullRepository = pullReference?.repository.toLowerCase()
  const searchPullRequests = Number.isSafeInteger(pullNumber) && pullNumber > 0
  const matchesPullRequest = (pull: RepositoryPullRequest) => pull.number === pullNumber
    && (!pullRepository || pull.repository.toLowerCase() === pullRepository)
  const patterns = terms.map(term => new RegExp(RegExp.escape(term), 'iu'))
  const metadataQuery = foldSearchQuery(terms.join(' '))
  const matchMessage = prepareMessageMatcher(terms)
  const pullRequests: ThreadSearchMatch[] = []

  const pickQuery = threadSearchPickQuery(subject)
  const candidates = []
  for (const session of [...state.sessions.values()].reverse()) {
    const workspace = state.workspaces.get(session.workspaceId)
    if (workspace?.profileId !== profileId || session.navigation?.archivedAt) continue
    const title = threadTitle(session)
    const project = workspace.scratch ? 'No project' : basename(workspace.path) || workspace.path
    const pullTitles = searchablePullRequestTitles(session)
    const fields: WeightedSearchField[] = [
      { value: foldSearchText(title), weight: 1, midWord: true },
      { value: foldSearchText(session.branch ?? ''), weight: 0.6 },
      { value: foldSearchText(project), weight: 0.25, context: true },
      ...pullTitles.map(({ field }) => field),
    ]
    candidates.push({
      session, fields, pullTitles, thread: { id: session.id, title, project },
      rank: threadSearchRank(session, history?.get(session.id), pickQuery, now),
    })
  }
  candidates.sort((left, right) =>
    right.rank.exact - left.rank.exact || right.rank.prefix - left.rank.prefix || right.rank.score - left.rank.score)

  const pullRequestIds = new Set<number>()
  if (searchPullRequests) {
    for (const { session, thread } of candidates) {
      const pullRequest = session.pullRequest && matchesPullRequest(session.pullRequest)
        ? session.pullRequest
        : session.linkedPullRequests?.find(matchesPullRequest)
      if (pullRequest) {
        pullRequestIds.add(thread.id)
        if (pullRequests.length < threadLimit)
          pullRequests.push({ ...thread, pullRequest: `${pullRequest.repository}#${pullRequest.number}` })
        if (!palette && pullRequests.length >= RESULT_LIMIT) return pullRequests
      }
    }
  }

  const metadata = candidates.filter(({ thread }) => !pullRequestIds.has(thread.id))
  const scoreMetadata = (typos: boolean) => metadata.flatMap((candidate) => {
    const match = matchSearchFields(metadataQuery, candidate.fields, { typos })
    return match ? [{ ...candidate, match, typos }] : []
  })
  let ranked = scoreMetadata(false)
  if (!pullRequests.length && !ranked.some(({ match }) => match.strong)) ranked = scoreMetadata(true)
  // Open history changes the order within a match class. A busy branch or
  // project match must not outrank a stronger word match in a title.
  const matchClass = (quality: number) => quality >= 1.5 ? 3 : quality >= 0.7 ? 2 : quality >= 0.4 ? 1 : 0
  ranked.sort((left, right) => {
    const leftClass = matchClass(left.match.quality)
    const rightClass = matchClass(right.match.quality)
    return Math.min(rightClass, 2) - Math.min(leftClass, 2)
      || right.rank.exact - left.rank.exact
      || rightClass - leftClass
      || right.rank.prefix - left.rank.prefix
      || Number(right.match.wholeWords) - Number(left.match.wholeWords)
      || right.match.quality * right.rank.score - left.match.quality * left.rank.score
  })

  const results: ThreadSearchMatch[] = [...pullRequests]
  for (const { session, thread, fields, pullTitles, match, typos } of ranked.slice(0, threadLimit - results.length)) {
    if (match.primaryRanges.length) {
      results.push({ ...thread, titleParts: metadataParts(thread.title, match.primaryRanges) })
    }
    else {
      const context = fields[2]!
      const pullHint = pullTitles.flatMap((entry) => {
        const hint = matchSearchFields(metadataQuery, [{ ...entry.field, weight: 1 }, context], { typos })
        return hint?.primaryRanges.length ? [{ ...entry, hint }] : []
      }).sort((left, right) => right.hint.quality - left.hint.quality)[0]
      const branch = session.branch && matchSearchFields(metadataQuery, [{ ...fields[1]!, weight: 1 }, context], { typos })
      if (pullHint && (!branch || pullHint.hint.quality * 0.5 >= branch.quality * 0.6)) {
        results.push({
          ...thread, pullRequest: `${pullHint.pull.repository}#${pullHint.pull.number}`,
          detail: { label: 'Pull request', parts: metadataParts(pullHint.title, pullHint.hint.primaryRanges) },
        })
      }
      else if (branch && branch.primaryRanges.length) {
        results.push({ ...thread, detail: { label: 'Branch', parts: metadataParts(session.branch, branch.primaryRanges) } })
      }
      else results.push(thread)
    }
  }

  if (!matchMessage || (!palette && results.length >= RESULT_LIMIT)) return results
  const remaining = palette ? PALETTE_MESSAGE_LIMIT : RESULT_LIMIT - results.length
  const titleMatches = new Set(ranked.map(({ thread }) => thread.id))
  const eligibleMessages = messageCandidates?.(terms)
  const messageMatches = []
  for (const { session, thread, rank } of metadata) {
    if (titleMatches.has(thread.id) || (eligibleMessages && !eligibleMessages.has(thread.id))) continue
    const hit = bestThreadMessage(session, matchMessage)
    if (!hit) continue
    messageMatches.push({
      thread,
      hit,
      pickedAt: Math.max(rank.exact, rank.prefix),
      score: (1 + Math.log2(1 + hit.hits)) * rank.score,
      activity: session.lastActivityAt ?? 0,
    })
  }
  messageMatches.sort((left, right) =>
    Number(right.hit.quality >= MESSAGE_PREFIX) - Number(left.hit.quality >= MESSAGE_PREFIX)
    || right.pickedAt - left.pickedAt
    || right.hit.quality - left.hit.quality
    || right.score - left.score
    || right.activity - left.activity)
  const longestTerm = Math.max(...terms.map(term => term.length))
  for (const { thread, hit } of messageMatches.slice(0, remaining)) {
    const excerpt = messageExcerpt(hit.text, hit.offset, longestTerm)
    results.push({ ...thread, excerpt, detail: searchDetail(excerpt, patterns, hit.label), turnId: hit.turnId })
  }
  return results
}
