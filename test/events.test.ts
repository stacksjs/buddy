import type { EventSink } from '../src/events/bus'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import process from 'node:process'
import { emitEvent } from '../src/events'
import { describeEvent, EventBus } from '../src/events/bus'
import { createSinks, createWebhookSink, notificationEnvNames, sign, WEBHOOK_PAYLOAD_VERSION } from '../src/events/sinks'
import { generateUnifiedWorkflow, getWorkflowPreset } from '../src/setup'
import { GitHubActionsTemplate } from '../src/templates/github-actions'
import { getDefaultLogger, Logger, setDefaultLogger } from '../src/utils/logger'

const ENV_VARS = ['SLACK_WEBHOOK_URL', 'DISCORD_WEBHOOK_URL', 'TEST_WEBHOOK_SECRET']
let saved: Record<string, string | undefined> = {}
const realFetch = globalThis.fetch

beforeEach(() => {
  saved = Object.fromEntries(ENV_VARS.map(name => [name, process.env[name]]))
  for (const name of ENV_VARS)
    delete process.env[name]
})

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined)
      delete process.env[name]
    else
      process.env[name] = value
  }
  globalThis.fetch = realFetch
})

/** A sink that records what it received. */
function recordingSink(name: string, events?: Parameters<EventBus['emit']>[0][]): EventSink & { received: string[] } {
  const received: string[] = []
  return {
    name,
    received,
    ...(events ? { events } : {}),
    async deliver(event) {
      received.push(event)
    },
  }
}

describe('event bus', () => {
  it('success case - delivers to every interested sink', async () => {
    const bus = new EventBus(Logger.quiet())
    const a = recordingSink('a')
    const b = recordingSink('b')
    bus.register(a)
    bus.register(b)

    await bus.emit('pr.created', { number: 1, title: 't', url: 'u', packages: [] })

    expect(a.received).toEqual(['pr.created'])
    expect(b.received).toEqual(['pr.created'])
  })

  it('success case - a sink receives only the events it subscribed to', async () => {
    const bus = new EventBus(Logger.quiet())
    const sink = recordingSink('selective', ['security.advisories'])
    bus.register(sink)

    await bus.emit('pr.created', { number: 1, title: 't', url: 'u', packages: [] })
    await bus.emit('security.advisories', { packages: [{ name: 'x', severity: 'high' }] })

    expect(sink.received).toEqual(['security.advisories'])
  })

  it('failure case - one failing sink does not stop the others', async () => {
    // Notification is a side effect of the work, never a precondition for it.
    const bus = new EventBus(Logger.quiet())
    const working = recordingSink('working')

    bus.register({
      name: 'broken',
      async deliver() {
        throw new Error('outage')
      },
    })
    bus.register(working)

    await expect(bus.emit('pr.created', { number: 1, title: 't', url: 'u', packages: [] })).resolves.toBeUndefined()
    expect(working.received).toEqual(['pr.created'])
  })

  it('edge case - emitting with no sinks is a no-op', async () => {
    const bus = new EventBus(Logger.quiet())

    await expect(bus.emit('scan.completed', { total: 0, major: 0, minor: 0, patch: 0 })).resolves.toBeUndefined()
    expect(bus.size).toBe(0)
  })
})

describe('event descriptions', () => {
  it('success case - describes each event in plain language', () => {
    expect(describeEvent('scan.completed', { total: 5, major: 1, minor: 2, patch: 2 })).toContain('5 update(s)')
    expect(describeEvent('pr.created', { number: 7, title: 'bump react', url: '', packages: [] })).toContain('#7')
    expect(describeEvent('pr.merged', { number: 7, title: 'bump react', strategy: 'squash' })).toContain('Merged #7')
    expect(describeEvent('run.failed', { command: 'scan', error: 'boom' })).toContain('boom')
    expect(describeEvent('pr.updated', { number: 8, title: 'bump react', url: '' })).toContain('Updated #8')
    expect(describeEvent('pr.closed', { number: 9, title: 'bump react', reason: 'satisfied' })).toContain('satisfied')
    expect(describeEvent('dashboard.updated', { number: 3, url: '' })).toContain('#3')
    expect(describeEvent('review.completed', { number: 4, findings: 2 })).toContain('2 finding(s)')
    expect(describeEvent('fixci.completed', { number: 5, action: 'lockfile', fixed: true })).toContain('(fixed)')
    expect(describeEvent('gate.failed', { number: 6, checks: ['title-format'] })).toContain('title-format')
  })
})

describe('emitEvent', () => {
  it('success case - builds sinks from the config and delivers the event', async () => {
    const bodies: any[] = []
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    await emitEvent(
      { webhooks: [{ url: 'https://example.test/hook' }] },
      'gate.failed',
      { number: 12, checks: ['description'] },
    )

    expect(bodies).toHaveLength(1)
    expect(bodies[0].event).toBe('gate.failed')
    expect(bodies[0].payload.checks).toEqual(['description'])
  })

  it('edge case - no configuration means no sinks and no network', async () => {
    globalThis.fetch = (async () => {
      throw new Error('unexpected network call')
    }) as unknown as typeof fetch

    await expect(emitEvent(undefined, 'run.failed', { command: 'scan', error: 'x' })).resolves.toBeUndefined()
  })
})

describe('sink construction', () => {
  it('failure case - builds no sinks without credentials', () => {
    expect(createSinks({ slack: {}, discord: {} })).toEqual([])
  })

  it('success case - builds a sink when its credential is present', () => {
    process.env.SLACK_WEBHOOK_URL = 'https://hooks.slack.test/x'

    expect(createSinks({ slack: {} }).map(sink => sink.name)).toEqual(['slack'])
  })

  it('success case - honours a custom environment variable name', () => {
    process.env.TEST_WEBHOOK_SECRET = 'https://hooks.slack.test/x'

    expect(createSinks({ slack: { webhookEnv: 'TEST_WEBHOOK_SECRET' } })).toHaveLength(1)
  })

  it('success case - always builds configured webhook sinks', () => {
    const sinks = createSinks({ webhooks: [{ url: 'https://example.test/hook' }] })

    expect(sinks.map(sink => sink.name)).toEqual(['webhook[0]'])
  })

  it('edge case - no configuration yields no sinks', () => {
    expect(createSinks(undefined)).toEqual([])
  })
})

describe('webhook delivery', () => {
  it('success case - posts a versioned payload', async () => {
    let body = ''
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      body = String(init.body)
      return new Response('ok', { status: 200 })
    }) as unknown as typeof fetch

    await createWebhookSink({ url: 'https://example.test/hook' })
      .deliver('pr.created', { number: 3, title: 't', url: 'u', packages: ['react'] })

    const parsed = JSON.parse(body)
    expect(parsed.version).toBe(WEBHOOK_PAYLOAD_VERSION)
    expect(parsed.event).toBe('pr.created')
    expect(parsed.payload.number).toBe(3)
  })

  it('success case - signs the payload so a receiver can verify it', async () => {
    // Without a signature this is an unauthenticated POST anyone could forge.
    process.env.TEST_WEBHOOK_SECRET = 'shared-secret'
    let headers: Record<string, string> = {}
    let body = ''

    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      headers = init.headers as Record<string, string>
      body = String(init.body)
      return new Response('ok', { status: 200 })
    }) as unknown as typeof fetch

    await createWebhookSink({ url: 'https://example.test/hook', secretEnv: 'TEST_WEBHOOK_SECRET' })
      .deliver('pr.created', { number: 3, title: 't', url: 'u', packages: [] })

    expect(headers['x-buddy-signature']).toBe(`sha256=${sign(body, 'shared-secret')}`)
  })

  it('failure case - an unsigned sink sends no signature header', async () => {
    let headers: Record<string, string> = {}
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      headers = init.headers as Record<string, string>
      return new Response('ok', { status: 200 })
    }) as unknown as typeof fetch

    await createWebhookSink({ url: 'https://example.test/hook' })
      .deliver('pr.created', { number: 1, title: 't', url: 'u', packages: [] })

    expect(headers['x-buddy-signature']).toBeUndefined()
  })

  it('failure case - a non-2xx response throws for the bus to contain', async () => {
    globalThis.fetch = (async () => new Response('nope', { status: 500, statusText: 'Server Error' })) as unknown as typeof fetch

    const sink = createWebhookSink({ url: 'https://example.test/hook' })

    await expect(sink.deliver('pr.created', { number: 1, title: 't', url: 'u', packages: [] })).rejects.toThrow()
  })

  it('success case - the signature changes with the payload', () => {
    expect(sign('a', 'secret')).not.toBe(sign('b', 'secret'))
    expect(sign('a', 'secret1')).not.toBe(sign('a', 'secret2'))
  })
})

describe('credentials of notifications', () => {
  const notifications = { slack: {}, webhooks: [{ url: 'https://example.test/hook', secretEnv: 'ACME_HOOK_SECRET' }] }

  it('failure case - says once that a configured destination has no credential', () => {
    const logger = Logger.silent()
    const warn = spyOn(logger, 'warn')
    const previous = getDefaultLogger()
    setDefaultLogger(logger)
    try {
      createSinks({ slack: { webhookEnv: 'UNSET_FOR_THIS_TEST' } })
      createSinks({ slack: { webhookEnv: 'UNSET_FOR_THIS_TEST' } })
    }
    finally {
      setDefaultLogger(previous)
    }
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('UNSET_FOR_THIS_TEST is not set')
  })

  it('success case - every generated workflow hands them to the steps that notify', () => {
    const config = { notifications }
    const workflows = [
      generateUnifiedWorkflow(true, getWorkflowPreset('standard'), { notifications }),
      ...Object.values(GitHubActionsTemplate.generateScheduledWorkflows(config)),
      GitHubActionsTemplate.generateComprehensiveWorkflow(config),
      GitHubActionsTemplate.generateDockerWorkflow(config),
      GitHubActionsTemplate.generateMonorepoWorkflow(config),
      GitHubActionsTemplate.generateTestingWorkflow(config),
    ]
    type Env = { env?: Record<string, string> }
    for (const source of workflows) {
      const workflow = Bun.YAML.parse(source) as Env & { jobs: Record<string, Env & { steps?: Array<Env & { run?: string }> }> }
      const notifying = Object.values(workflow.jobs).flatMap(job => job.steps ?? [])
        .filter(step => /@buddysh\/buddy (?:update|scan|dashboard|review|gate|fix-ci|handle-comment)/.test(step.run ?? ''))
      expect(notifying.length).toBeGreaterThan(0)
      for (const step of notifying) {
        const env = { ...workflow.env, ...step.env }
        expect([env.SLACK_WEBHOOK_URL, env.DISCORD_WEBHOOK_URL, env.ACME_HOOK_SECRET])
          .toEqual(['${{ secrets.SLACK_WEBHOOK_URL }}', '${{ secrets.DISCORD_WEBHOOK_URL }}', '${{ secrets.ACME_HOOK_SECRET }}'])
      }
    }
  })

  it('edge case - a name that is not a variable never reaches a workflow', () => {
    expect(notificationEnvNames({ slack: { webhookEnv: 'X }}\n run: evil' } })).toEqual(['SLACK_WEBHOOK_URL', 'DISCORD_WEBHOOK_URL'])
  })
})
