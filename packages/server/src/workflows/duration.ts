const unitMs = {
  nanoseconds: 0.000001,
  microseconds: 0.001,
  milliseconds: 1,
  seconds: 1_000,
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
  weeks: 604_800_000,
}

const textUnits = {
  nano: 'nanoseconds',
  micro: 'microseconds',
  milli: 'milliseconds',
  second: 'seconds',
  minute: 'minutes',
  hour: 'hours',
  day: 'days',
  week: 'weeks',
} as const

type TextUnit = keyof typeof textUnits
export type WorkflowDuration = number | bigint | readonly [seconds: number, nanoseconds: number]
  | `${number} ${TextUnit | `${TextUnit}s`}`
  | Partial<Record<keyof typeof unitMs, number>>

function milliseconds(value: WorkflowDuration) {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value) / 1_000_000
  if (typeof value === 'string') {
    const match = /^([\d]+(?:\.\d+)?|\.\d+)\s+(nano|micro|milli|second|minute|hour|day|week)s?$/u.exec(value.trim())
    return match ? Number(match[1]) * unitMs[textUnits[match[2] as TextUnit]] : NaN
  }
  if (Array.isArray(value)) {
    return value.length === 2 && value.every(field => typeof field === 'number' && Number.isFinite(field))
      ? value[0] * unitMs.seconds + value[1] * unitMs.nanoseconds : NaN
  }
  if (value === null || typeof value !== 'object') return NaN
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== null && prototype !== Object.prototype) return NaN
  let total = 0
  for (const [key, amount] of Object.entries(value)) {
    if (!Object.hasOwn(unitMs, key) || typeof amount !== 'number' || !Number.isFinite(amount)) return NaN
    total += amount * unitMs[key as keyof typeof unitMs]
  }
  return total
}

export function sleepDuration(value: WorkflowDuration, now: number) {
  const duration = milliseconds(value)
  const delay = Math.ceil(duration)
  return duration >= 0 && Number.isSafeInteger(delay) && Number.isFinite(new Date(now + delay).getTime()) ? delay : null
}
