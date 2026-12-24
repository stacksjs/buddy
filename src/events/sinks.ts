import type { BuddyEvents, EventSink } from './bus'
import { createHmac } from 'node:crypto'
import process from 'node:process'
import { redact } from '../ai/redact'
import { fetchWithTimeout } from '../utils/http'
import { getDefaultLogger } from '../utils/logger'
import { describeEvent } from './bus'

/** Payload schema version, so a webhook consumer can branch on shape changes. */
export const WEBHOOK_PAYLOAD_VERSION = 1

/** Notification destinations, as configured. */
export interface NotificationConfig {
  slack?: { webhookEnv?: string, events?: Array<keyof BuddyEvents> }
  discord?: { webhookEnv?: string, events?: Array<keyof BuddyEvents> }
  webhooks?: Array<{ url: string, secretEnv?: string, events?: Array<keyof BuddyEvents> }>
}

/** Variables to say something about once per process, however often sinks are built. */
const reportedMissing = new Set<string>()

/** Read a credential, saying so when a configured destination has none. */
function credential(name: string, destination: string): string | undefined {
  const value = readEnv(name)
  if (!value && !reportedMissing.has(name)) {
    reportedMissing.add(name)
    getDefaultLogger().warn(`⚠️ ${destination} notifications are configured, but ${name} is not set, so none are sent. In GitHub Actions, add it as a secret and to the \`env:\` of the step.`)
  }
  return value
}

/**
 * Name the environment variables the notifications of a project need.
 *
 * Slack's and Discord's own are always included, so that turning either on
 * later does not need new workflows.
 *
 * @param config - Notification configuration
 */
export function notificationEnvNames(config?: NotificationConfig): string[] {
  return [...new Set([
    'SLACK_WEBHOOK_URL',
    'DISCORD_WEBHOOK_URL',
    config?.slack?.webhookEnv,
    config?.discord?.webhookEnv,
    ...(config?.webhooks ?? []).map(webhook => webhook.secretEnv),
  ].filter((name): name is string => name !== undefined && /^[A-Z_]\w*$/i.test(name)))]
}

/**
 * Render those variables as entries of a workflow's `env:`, one per line.
 *
 * @param config - Notification configuration
 * @param indent - Spaces before each entry
 * @returns Lines that each start with a line break, to put after another entry
 */
export function notificationEnvEntries(config: NotificationConfig | undefined, indent: number): string {
  return notificationEnvNames(config).map(name => `\n${' '.repeat(indent)}${name}: \${{ secrets.${name} }}`).join('')
}

/**
 * Build sinks from configuration.
 *
 * Secrets are referenced by environment variable name rather than inlined, so
 * a notification target can be committed to the repository without committing
 * the credential that reaches it.
 *
 * @param config - Notification configuration
 * @returns Sinks for every destination whose credential is present
 */
export function createSinks(config: NotificationConfig | undefined): EventSink[] {
  if (!config)
    return []

  const sinks: EventSink[] = []

  if (config.slack) {
    const slackUrl = credential(config.slack.webhookEnv ?? 'SLACK_WEBHOOK_URL', 'Slack')
    if (slackUrl)
      sinks.push(createSlackSink(slackUrl, config.slack.events))
  }

  if (config.discord) {
    const discordUrl = credential(config.discord.webhookEnv ?? 'DISCORD_WEBHOOK_URL', 'Discord')
    if (discordUrl)
      sinks.push(createDiscordSink(discordUrl, config.discord.events))
  }

  for (const [index, webhook] of (config.webhooks ?? []).entries()) {
    if (webhook.secretEnv && !credential(webhook.secretEnv, 'Webhook'))
      continue
    sinks.push(createWebhookSink(webhook, index))
  }

  return sinks
}

/** Reject non-HTTPS or internal/private/metadata webhook targets to prevent SSRF. */
function validateWebhookUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  }
  catch {
    throw new Error('Invalid webhook URL')
  }

  if (parsed.protocol !== 'https:')
    throw new Error(`Refusing non-HTTPS webhook URL (protocol: ${parsed.protocol})`)

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host === '0.0.0.0'
    || host === '::1'
    || host === '::'
    || /^127\./.test(host)
    || /^10\./.test(host)
    || /^192\.168\./.test(host)
    || /^169\.254\./.test(host)
    || /^172\.(?:1[6-9]|2\d|3[01])\./.test(host)
    || /^(?:fc|fd)[0-9a-f]{2}:/i.test(host)
    || /^fe[89ab][0-9a-f]:/i.test(host)
    || /^::ffff:(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(host)
  ) {
    throw new Error(`Refusing private or loopback webhook host: ${host}`)
  }

  return parsed
}

/** Truncate on Unicode code-point boundaries so surrogate pairs are never split. */
function truncateCodePoints(value: string, max: number): string {
  if (value.length <= max)
    return value
  return Array.from(value).slice(0, max).join('')
}

/** Escape Slack mrkdwn special characters to prevent mention/link injection. */
function escapeSlackMrkdwn(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** Slack sink, rendering events as block messages. */
export function createSlackSink(url: string, events?: Array<keyof BuddyEvents>): EventSink {
  return {
    name: 'slack',
    ...(events?.length ? { events } : {}),
    async deliver(event, payload) {
      const description = truncateCodePoints(describeEvent(event, payload), 2500)
      const safeMrkdwn = escapeSlackMrkdwn(description)
      await post(url, {
        text: `Buddy: ${safeMrkdwn}`,
        blocks: [{
          type: 'section',
          text: { type: 'mrkdwn', text: `*Buddy*\n${safeMrkdwn}` },
        }],
      })
    },
  }
}

/** Discord sink, rendering events as embeds. */
export function createDiscordSink(url: string, events?: Array<keyof BuddyEvents>): EventSink {
  return {
    name: 'discord',
    ...(events?.length ? { events } : {}),
    async deliver(event, payload) {
      const isAlert = event === 'security.advisories' || event === 'run.failed' || event === 'gate.failed'
      await post(url, {
        allowed_mentions: { parse: [] },
        embeds: [{
          title: 'Buddy',
          description: truncateCodePoints(describeEvent(event, payload), 4000),
          color: isAlert ? 0xE0_1E_5A : 0x2E_B6_7D,
          timestamp: new Date().toISOString(),
        }],
      })
    },
  }
}

/**
 * Generic webhook sink, signed so a receiver can verify the sender.
 *
 * The signature is what makes this usable as an integration point rather than
 * an unauthenticated POST anyone could forge.
 */
export function createWebhookSink(
  webhook: { url: string, secretEnv?: string, events?: Array<keyof BuddyEvents> },
  index = 0,
): EventSink {
  const secret = webhook.secretEnv ? readEnv(webhook.secretEnv) : undefined

  return {
    name: `webhook[${index}]`,
    ...(webhook.events?.length ? { events: webhook.events } : {}),
    async deliver(event, payload) {
      const body = JSON.stringify({
        version: WEBHOOK_PAYLOAD_VERSION,
        event,
        payload,
        sentAt: new Date().toISOString(),
      })

      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (secret)
        headers['x-buddy-signature'] = `sha256=${sign(body, secret)}`

      await post(webhook.url, body, headers)
    },
  }
}

/** HMAC-SHA256 of a payload, as a receiver would recompute it. */
export function sign(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('hex')
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<void> {
  const parsed = validateWebhookUrl(url)
  const host = parsed.host

  let response: Response
  try {
    response = await fetchWithTimeout(parsed.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      redirect: 'error',
    })
  }
  catch (error) {
    // Never leak the full webhook URL (which contains the secret token for Slack/Discord).
    const raw = error instanceof Error ? error.message : String(error)
    const reason = raw
      .replaceAll(url, `https://${host}/[redacted]`)
      .replaceAll(parsed.href, `https://${host}/[redacted]`)
    throw new Error(`POST ${host} failed: ${redact(reason)}`)
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    // The URL itself is a credential for Slack and Discord webhooks.
    throw new Error(`${response.status} ${response.statusText} ${redact(detail.slice(0, 200))}`.trim())
  }
}

function readEnv(name: string): string | undefined {
  const value = process.env[name]
  return value?.trim() ? value.trim() : undefined
}
