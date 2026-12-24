import type { BuddyConfig } from '../types'
import process from 'node:process'
import { Buddy } from '../buddy'
import { Logger } from '../utils/logger'

export interface ScheduleConfig {
  /** Cron expression for scheduling */
  cron: string
  /** Timezone for scheduling (e.g., 'America/New_York') */
  timezone?: string
  /** Whether to run on startup */
  runOnStartup?: boolean
  /** Maximum runtime in milliseconds */
  maxRuntime?: number
}

export interface SchedulerJob {
  id: string
  name: string
  schedule: ScheduleConfig
  lastRun?: Date
  nextRun?: Date
  status: 'idle' | 'running' | 'error'
  config: BuddyConfig
}

const MAX_TIMEOUT_MS = 2_147_483_647

interface ParsedCron {
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  dayOfMonthWildcard: boolean
  dayOfWeekWildcard: boolean
}

export class Scheduler {
  private jobs = new Map<string, SchedulerJob>()
  private inFlightJobs = new Set<string>()
  private timers = new Map<string, NodeJS.Timeout>()
  private logger: Logger
  private isRunning = false
  private signalHandler: (() => void) | null = null

  constructor(verbose = false) {
    this.logger = verbose ? Logger.verbose() : Logger.quiet()
  }

  /**
   * Add a scheduled job
   */
  addJob(job: SchedulerJob): void {
    this.jobs.set(job.id, job)
    const nextRun = this.getNextRunTime(job.schedule.cron, job.schedule.timezone)
    job.nextRun = nextRun || undefined
    if (this.isRunning) {
      this.scheduleJob(job)
    }
    this.logger.info(`Scheduled job '${job.name}' with cron: ${job.schedule.cron}`)
  }

  /**
   * Remove a scheduled job
   */
  removeJob(jobId: string): void {
    const timer = this.timers.get(jobId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(jobId)
    }
    this.jobs.delete(jobId)
    this.logger.info(`Removed scheduled job: ${jobId}`)
  }

  /**
   * Start the scheduler
   */
  start(): void {
    if (this.isRunning) {
      this.logger.warn('Scheduler is already running')
      return
    }

    this.isRunning = true
    this.logger.info('🕒 Buddy Scheduler started')

    // Schedule all jobs
    for (const job of this.jobs.values()) {
      this.scheduleJob(job)

      // Run on startup if configured
      if (job.schedule.runOnStartup) {
        this.logger.info(`Running startup job: ${job.name}`)
        setImmediate(() => this.runJob(job))
      }
    }

    // Handle graceful shutdown
    if (!this.signalHandler) {
      this.signalHandler = () => {
        this.stop()
        process.exit(0)
      }
      process.on('SIGINT', this.signalHandler)
      process.on('SIGTERM', this.signalHandler)
    }
  }

  /**
   * Stop the scheduler
   */
  stop(): void {
    if (!this.isRunning)
      return

    this.isRunning = false
    this.logger.info('🛑 Stopping Buddy Scheduler...')

    // Clear all timers
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
    }
    this.timers.clear()

    if (this.signalHandler) {
      process.off('SIGINT', this.signalHandler)
      process.off('SIGTERM', this.signalHandler)
      this.signalHandler = null
    }

    this.logger.success('✅ Buddy Scheduler stopped')
  }

  /**
   * Get job status
   */
  getJobStatus(jobId: string): SchedulerJob | undefined {
    return this.jobs.get(jobId)
  }

  /**
   * List all jobs
   */
  getAllJobs(): SchedulerJob[] {
    return Array.from(this.jobs.values())
  }

  /**
   * Schedule a single job
   */
  private scheduleJob(job: SchedulerJob): void {
    // Clear existing timer
    const existingTimer = this.timers.get(job.id)
    if (existingTimer) {
      clearTimeout(existingTimer)
      this.timers.delete(job.id)
    }

    const nextRun = this.getNextRunTime(job.schedule.cron, job.schedule.timezone)
    job.nextRun = nextRun || undefined

    if (nextRun && this.isRunning) {
      this.armTimer(job, nextRun.getTime())
      this.logger.debug(`Job '${job.name}' scheduled for ${nextRun.toISOString()}`)
    }
  }

  /**
   * Arm a timer safely across 32-bit setTimeout limits (~24.85 days) and
   * early-fire timer jitter.
   */
  private armTimer(job: SchedulerJob, targetMs: number): void {
    if (!this.isRunning || !this.jobs.has(job.id))
      return

    const remaining = Math.max(0, targetMs - Date.now())
    const delay = Math.min(remaining, MAX_TIMEOUT_MS)

    const timer = setTimeout(() => {
      this.timers.delete(job.id)
      if (!this.isRunning || !this.jobs.has(job.id))
        return

      if (Date.now() < targetMs) {
        this.armTimer(job, targetMs)
        return
      }

      void this.runJob(job)
      this.scheduleJob(job)
    }, delay)

    this.timers.set(job.id, timer)
  }

  /**
   * Execute a job
   */
  private async runJob(job: SchedulerJob): Promise<void> {
    if (job.status === 'running' || this.inFlightJobs.has(job.id)) {
      this.logger.warn(`Job '${job.name}' is already running, skipping`)
      return
    }

    job.status = 'running'
    this.inFlightJobs.add(job.id)
    job.lastRun = new Date()

    this.logger.info(`🚀 Running scheduled job: ${job.name}`)

    const startTime = Date.now()
    const timeout = job.schedule.maxRuntime || 30 * 60 * 1000 // 30 minutes default
    let timeoutId: NodeJS.Timeout | undefined

    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Job timeout')), timeout)
      })

      const jobPromise = this.executeJob(job).finally(() => {
        this.inFlightJobs.delete(job.id)
      })
      // Prevent unhandled rejection if the timeout wins first and executeJob rejects later.
      jobPromise.catch(() => {})

      await Promise.race([jobPromise, timeoutPromise])

      const duration = Date.now() - startTime
      job.status = 'idle'

      this.logger.success(`✅ Job '${job.name}' completed in ${duration}ms`)
    }
    catch (error) {
      job.status = 'error'
      this.logger.error(`❌ Job '${job.name}' failed:`, error)
    }
    finally {
      if (timeoutId)
        clearTimeout(timeoutId)
    }
  }

  /**
   * Execute the actual Buddy update process
   */
  private async executeJob(job: SchedulerJob): Promise<void> {
    const buddy = new Buddy(job.config)

    // Run dependency scan
    const scanResult = job.config.repository
      ? await buddy.scanBaseBranch()
      : await buddy.scanForUpdates()

    if (scanResult.updates.length === 0) {
      this.logger.info('No dependency updates found')
      return
    }

    this.logger.info(`Found ${scanResult.updates.length} dependency updates`)

    // Create pull requests if repository is configured
    if (job.config.repository) {
      await buddy.createPullRequests(scanResult)
      this.logger.success(`Created pull requests for ${scanResult.groups.length} update groups`)
    }
    else {
      this.logger.info('Repository not configured, skipping PR creation')
    }
  }

  /**
   * Parse cron expression and get next run time
   */
  private getNextRunTime(cronExpression: string, timezone?: string): Date | null {
    try {
      // This is a simplified cron parser
      // In production, you'd want to use a proper cron library like 'node-cron'
      return this.parseCronExpression(cronExpression, timezone)
    }
    catch (error) {
      this.logger.error(`Invalid cron expression '${cronExpression}':`, error)
      return null
    }
  }

  /**
   * Full 5-field cron expression parser supporting lists, ranges, steps,
   * combined syntax (`1,5,10-15`, `0-30/5`, `5/15`), POSIX weekday 7 -> 0,
   * and DST-aware IANA timezones.
   */
  private parseCronExpression(cron: string, timezone?: string, from: Date = new Date()): Date {
    const parts = cron.trim().split(/\s+/)

    if (parts.length !== 5) {
      throw new Error('Cron expression must have 5 parts: minute hour day month dayOfWeek')
    }

    const [minuteStr, hourStr, dayStr, monthStr, dayOfWeekStr] = parts
    const parsed: ParsedCron = {
      minutes: new Set(this.parseCronField(minuteStr, 0, 59)),
      hours: new Set(this.parseCronField(hourStr, 0, 23)),
      daysOfMonth: new Set(this.parseCronField(dayStr, 1, 31)),
      months: new Set(this.parseCronField(monthStr, 1, 12)),
      daysOfWeek: new Set(this.parseCronField(dayOfWeekStr, 0, 7).map(d => (d === 7 ? 0 : d))),
      dayOfMonthWildcard: dayStr === '*',
      dayOfWeekWildcard: dayOfWeekStr === '*',
    }

    if (
      parsed.minutes.size === 0
      || parsed.hours.size === 0
      || parsed.daysOfMonth.size === 0
      || parsed.months.size === 0
      || parsed.daysOfWeek.size === 0
    ) {
      throw new Error(`Invalid cron field in expression '${cron}'`)
    }

    const zone = this.resolveTimezone(timezone)
    const formatter = new Intl.DateTimeFormat('en-US', {
      ...(zone ? { timeZone: zone } : {}),
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    })

    // Start searching at the next whole minute strictly after `from`.
    const fromParts = this.extractZoneParts(formatter, from)
    const candidateMs = Math.floor(from.getTime() / 60_000) * 60_000 + 60_000
    const maxEndMs = candidateMs + 4 * 366 * 24 * 60 * 60_000 // up to 4 years (handles Feb 29)
    let cursor = candidateMs

    while (cursor <= maxEndMs) {
      const z = this.extractZoneParts(formatter, new Date(cursor))

      // On DST fall-back days, skip a repeated local wall-clock minute matching
      // `from` so a daily job never fires twice for the same local time.
      if (
        z.month === fromParts.month
        && z.day === fromParts.day
        && z.hour === fromParts.hour
        && z.minute === fromParts.minute
      ) {
        cursor += 60_000
        continue
      }

      if (!parsed.months.has(z.month)) {
        const remainingMinutes = Math.max(1, (24 - z.hour) * 60 - z.minute)
        cursor += (remainingMinutes > 60 ? remainingMinutes - 60 : remainingMinutes) * 60_000
        continue
      }

      const dayMatches = parsed.dayOfMonthWildcard && parsed.dayOfWeekWildcard
        ? true
        : parsed.dayOfMonthWildcard
          ? parsed.daysOfWeek.has(z.weekday)
          : parsed.dayOfWeekWildcard
            ? parsed.daysOfMonth.has(z.day)
            : parsed.daysOfMonth.has(z.day) || parsed.daysOfWeek.has(z.weekday)

      if (!dayMatches) {
        const remainingMinutes = Math.max(1, (24 - z.hour) * 60 - z.minute)
        cursor += (remainingMinutes > 60 ? remainingMinutes - 60 : remainingMinutes) * 60_000
        continue
      }

      if (!parsed.hours.has(z.hour)) {
        const remainingMinutes = Math.max(1, 60 - z.minute)
        cursor += remainingMinutes * 60_000
        continue
      }

      if (parsed.minutes.has(z.minute)) {
        return new Date(cursor)
      }

      cursor += 60_000
    }

    throw new Error(`No matching run time found within 4 years for cron expression '${cron}'`)
  }

  private resolveTimezone(timezone?: string): string | undefined {
    if (!timezone)
      return undefined
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date())
      return timezone
    }
    catch {
      this.logger.warn(`⚠️ Unknown timezone "${timezone}", scheduling in host time instead`)
      return undefined
    }
  }

  private extractZoneParts(formatter: Intl.DateTimeFormat, date: Date): {
    month: number
    day: number
    weekday: number
    hour: number
    minute: number
  } {
    const weekdayMap: Record<string, number> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    }
    let month = 1
    let day = 1
    let weekday = 0
    let hour = 0
    let minute = 0

    for (const part of formatter.formatToParts(date)) {
      switch (part.type) {
        case 'month':
          month = Number(part.value)
          break
        case 'day':
          day = Number(part.value)
          break
        case 'weekday':
          weekday = weekdayMap[part.value] ?? 0
          break
        case 'hour':
          hour = Number(part.value) % 24
          break
        case 'minute':
          minute = Number(part.value)
          break
      }
    }

    return { month, day, weekday, hour, minute }
  }

  /**
   * Parse an individual cron field supporting lists, ranges, steps, and
   * combinations (e.g. `1,5,10-15`, `0-30/5`, `5/15`, `*\/10`).
   * Returns `[]` for malformed input.
   */
  private parseCronField(field: string, min: number, max: number): number[] {
    const values = new Set<number>()
    const tokens = field.split(',')

    for (const rawToken of tokens) {
      const token = rawToken.trim()
      if (!token)
        return []

      const slashParts = token.split('/')
      if (slashParts.length > 2)
        return []

      const [base, stepStr] = slashParts
      const step = stepStr !== undefined ? (/^\d+$/.test(stepStr) ? Number(stepStr) : Number.NaN) : 1
      if (!Number.isInteger(step) || step <= 0)
        return []

      let rangeStart: number
      let rangeEnd: number

      if (base === '*') {
        rangeStart = min
        rangeEnd = max
      }
      else if (base.includes('-')) {
        const bounds = base.split('-')
        if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1]))
          return []
        rangeStart = Number(bounds[0])
        rangeEnd = Number(bounds[1])
        if (!Number.isInteger(rangeStart) || !Number.isInteger(rangeEnd) || rangeEnd < rangeStart)
          return []
        if (rangeStart < min || rangeEnd > max)
          return []
      }
      else {
        if (!/^\d+$/.test(base))
          return []
        const single = Number(base)
        if (!Number.isInteger(single) || single < min || single > max)
          return []
        rangeStart = single
        rangeEnd = stepStr !== undefined ? max : single
      }

      for (let v = rangeStart; v <= rangeEnd; v += step) {
        values.add(v)
      }
    }

    return [...values].sort((a, b) => a - b)
  }

  /**
   * Create a job from configuration
   */
  static createJobFromConfig(config: BuddyConfig, jobId = 'default'): SchedulerJob {
    const schedule: ScheduleConfig = {
      cron: config.schedule?.cron || '0 2 * * 1', // Default: Monday 2 AM
      timezone: config.schedule?.timezone,
      runOnStartup: false,
      maxRuntime: 30 * 60 * 1000, // 30 minutes
    }

    return {
      id: jobId,
      name: `Buddy Dependency Updates (${jobId})`,
      schedule,
      status: 'idle',
      config,
    }
  }

  /**
   * Predefined schedule presets
   */
  static readonly PRESETS = {
    DAILY: '0 2 * * *', // 2 AM daily
    WEEKLY: '0 2 * * 1', // 2 AM Monday
    WEEKDAYS: '0 2 * * 1-5', // 2 AM weekdays
    TWICE_WEEKLY: '0 2 * * 1,4', // 2 AM Monday and Thursday
    MONTHLY: '0 2 1 * *', // 2 AM first of month
    HOURLY: '0 * * * *', // Every hour
    CUSTOM: (minute: number, hour: number, dayOfWeek = '*') => `${minute} ${hour} * * ${dayOfWeek}`,
  }
}
