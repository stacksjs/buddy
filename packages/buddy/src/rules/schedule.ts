import { fallsOnDay, isCron, parseCron } from '../scheduler/cron'

/** Calendar fields of an instant, in a given time zone. */
function partsIn(date: Date, timezone?: string): { hour: number, day: number, month: number, weekday: number } {
  if (!timezone) {
    return {
      hour: date.getHours(),
      day: date.getDate(),
      month: date.getMonth() + 1,
      weekday: date.getDay(),
    }
  }

  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: 'numeric',
      hour12: false,
      day: 'numeric',
      month: 'numeric',
      weekday: 'short',
    })
  }
  catch {
    return {
      hour: date.getHours(),
      day: date.getDate(),
      month: date.getMonth() + 1,
      weekday: date.getDay(),
    }
  }

  const parts = Object.fromEntries(
    formatter.formatToParts(date).map(part => [part.type, part.value]),
  )

  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

  return {
    // Some locales render midnight as 24; cron counts it as hour 0.
    hour: Number(parts.hour) % 24,
    day: Number(parts.day),
    month: Number(parts.month),
    weekday: Math.max(0, weekdays.indexOf(parts.weekday)),
  }
}

/**
 * Whether an instant falls inside a schedule's window.
 *
 * A rule's `schedule` says *when its updates may be proposed*, not when a run
 * happens — the run's own cron decides that. So "weekend-only majors"
 * (`* * * * 6,0`) holds majors back on a Tuesday run and lets them through on
 * a Saturday one. The hour counts too: `0 0 * * 6,0` only admits a run that
 * starts in the first hour of the day.
 *
 * Standard cron semantics apply to the day fields: when both day-of-month and
 * day-of-week are restricted, either matching is enough.
 *
 * A malformed expression matches nothing. Silently treating a typo as "always"
 * would mean a schedule the user believed was holding updates back was doing
 * nothing at all.
 *
 * @param cron - A 5-field cron expression
 * @param now - Instant to test (default: current time)
 * @param timezone - IANA zone the expression is written in (default: local)
 * @returns Whether updates governed by this schedule may be proposed now
 * @example
 * ```ts
 * if (!matchesSchedule('* * * * 6,0', new Date()))
 *   return // outside the weekend window
 * ```
 */
export function matchesSchedule(cron: string, now: Date = new Date(), timezone?: string): boolean {
  if (!isCron(cron))
    return false

  const window = parseCron(cron)
  const { hour, ...date } = partsIn(now, timezone)
  // The minute is left out: a run is not instantaneous, and a rule that only
  // applied in the minute a cron fires would be a coin toss.
  return window.hours.has(hour) && fallsOnDay(window, date)
}
