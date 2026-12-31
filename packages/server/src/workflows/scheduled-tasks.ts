/**
 * A prompt saved to run later.
 *
 * A workflow schedule fires a definition the host has already loaded from a
 * file, so it can only run work somebody wrote into the project. A scheduled
 * task carries the prompt itself, which is what makes it savable from the app
 * with no file on the host at all. The two share only the question of when the
 * next firing is due, and they answer it through the same code below so a task
 * and a schedule can never disagree about when 09:00 is.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { nextScheduleAt } from './schedules'

export type ScheduledTaskSchedule =
  | { mode: 'fixed', timeOfDay: string, weekdays: number[] }
  | { mode: 'once', runAt: number }
  | { mode: 'interval', everyMs: number }
  | { mode: 'webhook' }

export type ScheduledTaskWorktree = 'default' | 'new' | 'none'

export type ScheduledTask = {
  id: string
  profile: number
  title: string
  prompt: string
  /** The trusted project the thread opens in, or null to use the profile's only one. */
  project: number | null
  enabled: boolean
  schedule: ScheduledTaskSchedule
  /** Optional provider driver override (e.g. 'claude', 'codex'). */
  driver: string | null
  /** Optional model override passed to the agent thread. */
  model: string | null
  /** Worktree strategy: default workspace setting, new isolated worktree, or direct checkout. */
  worktree: ScheduledTaskWorktree
  /** Optional existing thread to continue instead of opening a new one. */
  threadId: number | null
  /** Optional HMAC-SHA256 shared secret for webhook tasks (stored on host, never echoed). */
  webhookSecret: string | null
  /** Optional event or header=value delivery filter for webhook tasks. */
  deliveryFilter: string | null
  /** Optional header name or key expression used to coalesce duplicate webhook deliveries. */
  coalesceKey: string | null
  createdAt: number
  updatedAt: number
  /** When it is next due, or null when nothing is owed: a webhook task, or a past single run. */
  nextAt: number | null
  lastFiredAt: number | null
  /** The thread the last firing started, so a run can be traced back to the task. */
  lastSessionId: number | null
  /** Why the latest firing started nothing. The next one that starts clears it. */
  problem: string | null
  problemAt: number | null
}

export type ScheduledTaskInput = {
  id?: unknown
  title?: unknown
  prompt?: unknown
  project?: unknown
  enabled?: unknown
  mode?: unknown
  timeOfDay?: unknown
  weekdays?: unknown
  runAt?: unknown
  everyMinutes?: unknown
  driver?: unknown
  model?: unknown
  worktree?: unknown
  threadId?: unknown
  webhookSecret?: unknown
  deliveryFilter?: unknown
  coalesceKey?: unknown
}

/** What a save refused, in the terms the page and the endpoint both report. */
export type ScheduledTaskProblem =
  | 'id' | 'title' | 'prompt' | 'project' | 'mode'
  | 'time-of-day' | 'weekdays' | 'run-at' | 'run-at-missing' | 'interval'
  | 'driver' | 'model' | 'worktree' | 'thread' | 'webhook-secret' | 'delivery-filter' | 'coalesce-key'

export const scheduledTaskId = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u
export const maxScheduledTaskPrompt = 100_000
const localDateTime = /^([12]\d{3})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):([0-5]\d)$/u
const timeOfDay = /^([01]?\d|2[0-3]):([0-5]\d)$/u
const minute = 60_000
const maxInterval = 365 * 24 * 60 * minute

/**
 * The parts of a local date and time, if the value has the shape of one and names
 * a day the calendar has. A date such as the 30th of February is a malformed
 * value rather than an hour a zone skips, and UTC skips no hours, so asking it
 * separates the two before any zone is involved.
 */
function localDateTimeParts(value: string) {
  const match = localDateTime.exec(value.trim())
  if (!match) return null
  const parts = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]),
    hour: Number(match[4]), minutes: Number(match[5]) }
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day))
  return utc.getUTCMonth() === parts.month - 1 && utc.getUTCDate() === parts.day ? parts : null
}

/**
 * A local date and time, as a `datetime-local` field sends it: no offset at all.
 * The host resolves it in its own zone, so a task saved for 09:00 fires when the
 * host's clock reads 09:00 rather than when the browser's does.
 *
 * An hour the clocks skip has no instant to fire in, so it is refused rather
 * than quietly moved an hour. An hour that repeats when the clocks go back has
 * two, and this takes the first, which is what a local Date does.
 */
export function readLocalDateTime(value: string) {
  const parts = localDateTimeParts(value)
  if (!parts) return null
  const { year, month, day, hour, minutes } = parts
  const at = new Date(year, month - 1, day, hour, minutes, 0, 0)
  // A skipped hour lands on a different clock time, so reading the parts back
  // catches it without this needing to know what zone the host keeps.
  if (at.getFullYear() !== year || at.getMonth() !== month - 1 || at.getDate() !== day
    || at.getHours() !== hour || at.getMinutes() !== minutes) return null
  return at.getTime()
}

/** The reverse, so a saved time can be put back into the field that sent it. */
export function writeLocalDateTime(at: number) {
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function readWeekdays(input: unknown) {
  const values = input === undefined || input === null || input === '' ? []
    : Array.isArray(input) ? input
      : typeof input === 'string' ? input.split(',').filter(part => part.trim()) : null
  if (values === null) return null
  const days = values.map(Number)
  if (days.some(day => !Number.isInteger(day) || day < 0 || day > 6)) return null
  const unique = [...new Set(days)].sort((left, right) => left - right)
  // Every day is the same schedule as no day named, and storing it that way keeps
  // one shape for the daily walk to read.
  return unique.length === 7 ? [] : unique
}

/**
 * Read a schedule out of what a form or an endpoint sent. Everything arrives as
 * text, because the fields that carry it are text: a time input, a
 * `datetime-local` input, and a number of minutes typed into a box.
 */
export function readScheduledTaskSchedule(input: ScheduledTaskInput): ScheduledTaskSchedule | { error: ScheduledTaskProblem } {
  const mode = typeof input.mode === 'string' ? input.mode.trim() : ''
  if (mode === 'webhook') return { mode: 'webhook' }
  if (mode === 'once') {
    const value = typeof input.runAt === 'string' ? input.runAt : ''
    // A value that is not a date and time at all is told apart from one that is,
    // but names an hour the host's zone does not have.
    if (localDateTimeParts(value) === null) return { error: 'run-at' as const }
    const runAt = readLocalDateTime(value)
    return runAt === null ? { error: 'run-at-missing' as const } : { mode: 'once', runAt }
  }
  if (mode === 'interval') {
    const minutes = Number(typeof input.everyMinutes === 'string' ? input.everyMinutes.trim() : input.everyMinutes)
    const everyMs = Math.round(minutes * minute)
    if (!Number.isFinite(minutes) || !Number.isSafeInteger(everyMs) || everyMs < minute || everyMs > maxInterval)
      return { error: 'interval' as const }
    return { mode: 'interval', everyMs }
  }
  if (mode !== 'fixed') return { error: 'mode' as const }
  const time = typeof input.timeOfDay === 'string' && timeOfDay.exec(input.timeOfDay.trim())
  if (!time) return { error: 'time-of-day' as const }
  const weekdays = readWeekdays(input.weekdays)
  if (weekdays === null) return { error: 'weekdays' as const }
  return { mode: 'fixed', timeOfDay: time[1]!.padStart(2, '0') + ':' + time[2], weekdays }
}

/**
 * When the schedule is next due. A webhook task has no next time: it waits for
 * its address to be called. A single run that has passed has none either, so a
 * task that already fired is not owed a second firing.
 */
export function nextScheduledTaskAt(schedule: ScheduledTaskSchedule, now: number) {
  if (schedule.mode === 'webhook') return null
  if (schedule.mode === 'once') return schedule.runAt > now ? schedule.runAt : null
  if (schedule.mode === 'interval') return now + schedule.everyMs
  // The daily walk the workflow schedules already use, so a fixed time means the
  // same thing to a task as it does to a schedule, skipped and repeated hours
  // included.
  return nextScheduleAt({ id: 'task', profile: 1, timeOfDay: schedule.timeOfDay, weekdays: schedule.weekdays }, now)
}

/**
 * Whether a due task should still fire. A fixed time missed by more than ten
 * minutes, because the host was off, is let go rather than fired late, which is
 * the rule the workflow schedules keep. An interval has no such hour of the day
 * to be late for, so it fires as soon as the host is back.
 */
export function shouldFireScheduledTask(schedule: ScheduledTaskSchedule, dueAt: number, now: number) {
  if (schedule.mode === 'webhook') return false
  return dueAt <= now && (schedule.mode !== 'fixed' || now - dueAt <= 10 * minute)
}

export type ScheduledTaskFields = {
  id: string | null
  title: string
  prompt: string
  project: number | null
  enabled: boolean
  driver: string | null
  model: string | null
  worktree: ScheduledTaskWorktree
  threadId: number | null
  webhookSecret: string | null
  deliveryFilter: string | null
  coalesceKey: string | null
}

const optionalText = (value: unknown, max: number): string | null | undefined => {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > max || /\p{Cc}/u.test(trimmed)) return undefined
  return trimmed
}

/** The fields of a save that are not the schedule, read the same way for both. */
export function readScheduledTaskFields(input: ScheduledTaskInput): ScheduledTaskFields | { error: ScheduledTaskProblem } {
  const id = input.id === undefined || input.id === null || input.id === '' ? null : input.id
  if (id !== null && (typeof id !== 'string' || !scheduledTaskId.test(id))) return { error: 'id' as const }
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title || title.length > 256 || /\p{Cc}/u.test(title)) return { error: 'title' as const }
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  if (!prompt || prompt.length > maxScheduledTaskPrompt) return { error: 'prompt' as const }
  const supplied = input.project === undefined || input.project === null || input.project === '' ? null : Number(input.project)
  if (supplied !== null && (!Number.isSafeInteger(supplied) || supplied < 1)) return { error: 'project' as const }
  const driver = optionalText(input.driver, 64)
  if (driver === undefined) return { error: 'driver' as const }
  const model = optionalText(input.model, 200)
  if (model === undefined) return { error: 'model' as const }
  const rawWorktree = input.worktree === undefined || input.worktree === null || input.worktree === '' ? 'default' : input.worktree
  if (rawWorktree !== 'default' && rawWorktree !== 'new' && rawWorktree !== 'none') return { error: 'worktree' as const }
  const threadId = input.threadId === undefined || input.threadId === null || input.threadId === '' ? null : Number(input.threadId)
  if (threadId !== null && (!Number.isSafeInteger(threadId) || threadId < 1)) return { error: 'thread' as const }
  const webhookSecret = optionalText(input.webhookSecret, 256)
  if (webhookSecret === undefined) return { error: 'webhook-secret' as const }
  const deliveryFilter = optionalText(input.deliveryFilter, 256)
  if (deliveryFilter === undefined || (deliveryFilter !== null && !isValidDeliveryFilter(deliveryFilter))) {
    return { error: 'delivery-filter' as const }
  }
  const coalesceKey = optionalText(input.coalesceKey, 128)
  if (coalesceKey === undefined) return { error: 'coalesce-key' as const }
  // Absent means enabled: a form that has never shown the checkbox should not
  // save a task that silently never fires.
  const enabled = input.enabled === undefined ? true
    : input.enabled === true || input.enabled === 'on' || input.enabled === '1' || input.enabled === 'true'
  return {
    id, title, prompt, project: supplied, enabled,
    driver, model, worktree: rawWorktree, threadId, webhookSecret, deliveryFilter, coalesceKey,
  }
}

const signatureHeaders = ['x-harness-signature-256', 'x-hub-signature-256']
const eventHeaders = ['x-harness-event', 'x-github-event', 'x-gitlab-event', 'x-gitea-event']

/** Verify an HMAC-SHA256 webhook signature against the raw request body. */
export function verifyScheduledTaskSignature(secret: string, body: string, headers: Record<string, string>): boolean {
  const header = signatureHeaders.map(name => headers[name]).find(Boolean)
  if (!header) return false
  const hex = header.startsWith('sha256=') ? header.slice(7).trim() : header.trim()
  if (!/^[\da-f]{64}$/iu.test(hex)) return false
  const expected = createHmac('sha256', secret).update(body).digest()
  const actual = Buffer.from(hex, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** Validate webhook delivery filters, rejecting empty or trailing dot path segments. */
export function isValidDeliveryFilter(filter: string): boolean {
  const trimmed = filter.trim()
  if (!trimmed) return false
  const eq = trimmed.indexOf('=')
  if (eq === 0) return false
  const key = (eq > 0 ? trimmed.slice(0, eq) : trimmed).trim()
  if (!key) return false
  if (key.includes('.')) {
    const segments = key.split('.')
    if (segments.some(segment => segment.trim().length === 0)) return false
  }
  return true
}

function readJsonDotPath(root: unknown, segments: string[]): unknown {
  let cursor: unknown = root
  for (const segment of segments) {
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return undefined
    if (!Object.prototype.hasOwnProperty.call(cursor, segment)) return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

/** The document a webhook sent: JSON, or GitHub's form encoding with the JSON in `payload`. */
export function readScheduledTaskPayload(headers: Record<string, string>, body: string): unknown {
  const form = /^application\/x-www-form-urlencoded\b/iu.test(headers['content-type'] ?? '')
  const text = form ? new URLSearchParams(body).get('payload') : body
  if (!text) return form ? Object.fromEntries(new URLSearchParams(body)) : undefined
  try { return JSON.parse(text) }
  catch { return undefined }
}

/** Check whether a webhook request matches an optional `header=value`, `body.path=value`, or event-name filter. */
export function matchesScheduledTaskFilter(
  filter: string | null | undefined,
  headers: Record<string, string>,
  payload?: unknown,
): boolean {
  if (!filter) return true
  if (!isValidDeliveryFilter(filter)) return false
  const eq = filter.indexOf('=')
  if (eq > 0) {
    const rawKey = filter.slice(0, eq).trim()
    const expected = filter.slice(eq + 1).trim()
    if (rawKey.includes('.')) {
      const segments = rawKey.split('.')
      const pathSegments = (segments[0] === 'body' || segments[0] === 'payload') ? segments.slice(1) : segments
      if (pathSegments.length === 0) return false
      const resolved = readJsonDotPath(payload, pathSegments)
      return resolved !== undefined && String(resolved).trim() === expected
    }
    const name = rawKey.toLowerCase()
    return (headers[name] ?? '').trim() === expected
  }
  const expected = filter.trim()
  return eventHeaders.some(name => (headers[name] ?? '').trim() === expected)
}
