import { describe, expect, it } from 'bun:test'
import { matchesSchedule } from '../src/rules/schedule'
import { expandCron, fallsOnDay, isCron, parseCron } from '../src/scheduler/cron'
import { getWorkflowPreset, schedulePlan } from '../src/setup'

describe('cron expressions', () => {
  it('success case - expands wildcards, lists, ranges and steps', () => {
    const hours = (field: string): number[] => [...parseCron(`0 ${field} * * *`).hours]
    expect(hours('*')).toHaveLength(24)
    expect(hours('1,3')).toEqual([1, 3])
    expect(hours('1-3')).toEqual([1, 2, 3])
    expect(hours('0-6/2')).toEqual([0, 2, 4, 6])
    expect(hours('20/2')).toEqual([20, 22])
  })

  it('success case - reads names, and both numbers Sunday has', () => {
    const weekdays = (field: string): number[] => [...parseCron(`0 9 * * ${field}`).daysOfWeek].sort()
    expect(weekdays('MON-FRI')).toEqual([1, 2, 3, 4, 5])
    expect(weekdays('6,7')).toEqual([0, 6])
    expect(weekdays('fri-sun')).toEqual([0, 5, 6])
    expect(weekdays('*')).toHaveLength(7)
    expect([...parseCron('0 9 1 JAN,JUL *').months]).toEqual([1, 7])
  })

  it('success case - a rule schedule with names has a window', () => {
    const tuesday = new Date('2026-08-11T09:30:00Z')
    expect(matchesSchedule('0 9 * * MON-FRI', tuesday, 'UTC')).toBe(true)
    expect(matchesSchedule('0 9 * * SAT,SUN', tuesday, 'UTC')).toBe(false)
  })

  it('success case - writes nicknames out, which GitHub Actions does not know', () => {
    expect(expandCron('@Daily')).toBe('0 0 * * *')
    expect(expandCron(' 0 9 * * MON ')).toBe('0 9 * * MON')

    const preset = getWorkflowPreset('standard')
    const plan = schedulePlan({ ...preset, custom: [{ name: 'nightly', schedule: '@daily', strategy: 'patch', autoMerge: false }] })
    expect(plan.map(({ cron }) => cron)).toContain('0 0 * * *')
    expect(plan.map(({ cron }) => cron)).not.toContain('@daily')
  })

  it('edge case - either day field is enough when both are restricted', () => {
    const cron = parseCron('0 0 15 * MON')
    expect(fallsOnDay(cron, { month: 8, day: 15, weekday: 6 })).toBe(true)
    expect(fallsOnDay(cron, { month: 8, day: 17, weekday: 1 })).toBe(true)
    expect(fallsOnDay(cron, { month: 8, day: 18, weekday: 2 })).toBe(false)
  })

  it('failure case - rejects what no scheduler here could run', () => {
    for (const cron of ['0 0 * *', '0 0 0 * * *', '0 25 * * *', '0 0 32 * *', '0 0 * 13 *', '0 abc * * *', '0 3-1 * * *', '0 */0 * * *', '0 0 * * FOO', '0 1- * * *', '0 , * * *', '@reboot', ''])
      expect(isCron(cron)).toBe(false)
    expect(() => parseCron('0 25 * * *')).toThrow('invalid cron field "25" for the hour')
  })
})
