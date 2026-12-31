/** The values each field of a cron expression admits. */
export interface Cron {
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  /** Sunday is 0 */
  daysOfWeek: Set<number>
}

interface Field {
  name: string
  min: number
  max: number
  /** What the values are also called, starting at `min` */
  names?: string[]
}

const FIELDS: Field[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'] },
  // 7 is Sunday as well, which is what lets a range end on it.
  { name: 'day of week', min: 0, max: 7, names: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] },
]

const NICKNAMES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

/**
 * Write a nickname such as `@daily` out as five fields.
 *
 * GitHub Actions accepts no nicknames, so workflows need them written out.
 *
 * @param expression - Cron expression
 * @returns Five fields, or the expression as it was
 */
export function expandCron(expression: string): string {
  return NICKNAMES[expression.trim().toLowerCase()] ?? expression.trim()
}

/**
 * Parse a five-field cron expression.
 *
 * Reads lists, ranges, steps, the names of months and weekdays, and nicknames
 * such as `@daily`.
 *
 * @param expression - Cron expression
 * @returns What each field admits
 * @throws When it is not one, naming the field that is wrong
 * @example
 * ```ts
 * parseCron('0 9 * * MON-FRI').daysOfWeek // Set { 1, 2, 3, 4, 5 }
 * ```
 */
export function parseCron(expression: string): Cron {
  const parts = expandCron(expression).split(/\s+/)
  if (parts.length !== FIELDS.length)
    throw new Error(`expected 5 fields (minute, hour, day of month, month, day of week), got ${parts.length}`)

  const [minutes, hours, daysOfMonth, months, daysOfWeek] = parts.map((part, index) => {
    const values = expandField(part, FIELDS[index]!)
    if (!values)
      throw new Error(`invalid cron field ${JSON.stringify(part)} for the ${FIELDS[index]!.name}`)
    return values
  }) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>]

  if (daysOfWeek.delete(7))
    daysOfWeek.add(0)
  return { minutes, hours, daysOfMonth, months, daysOfWeek }
}

/** Whether a string is a cron expression {@link parseCron} understands. */
export function isCron(expression: string): boolean {
  try {
    return Boolean(parseCron(expression))
  }
  catch {
    return false
  }
}

/** Whether an expression falls on a day. With both day fields restricted, either is enough. */
export function fallsOnDay(cron: Cron, { month, day, weekday }: { month: number, day: number, weekday: number }): boolean {
  if (!cron.months.has(month))
    return false
  const isRestricted = cron.daysOfMonth.size < 31 && cron.daysOfWeek.size < 7
  return isRestricted
    ? cron.daysOfMonth.has(day) || cron.daysOfWeek.has(weekday)
    : cron.daysOfMonth.has(day) && cron.daysOfWeek.has(weekday)
}

function expandField(field: string, { min, max, names = [] }: Field): Set<number> | null {
  const valueOf = (token: string): number | null => {
    const named = names.indexOf(token.toUpperCase())
    return named >= 0 ? named + min : /^\d+$/.test(token) ? Number(token) : null
  }

  const values = new Set<number>()
  for (const part of field.split(',')) {
    const [range, step = '1', ...rest] = part.split('/')
    if (!range || rest.length > 0 || !/^\d+$/.test(step) || Number(step) < 1)
      return null

    const bounds = range === '*' ? [min, names.length === 7 ? 6 : max] : range.split('-').map(valueOf)
    const [from, to = part.includes('/') ? max : from] = bounds
    if (bounds.length > 2 || from == null || to == null)
      return null
    // `FRI-SUN` ends on the other name Sunday has.
    const end = to === 0 && from > 0 && names.length === 7 ? 7 : to
    if (from < min || end > max || from > end)
      return null

    for (let value = from; value <= end; value += Number(step))
      values.add(value)
  }
  return values
}
