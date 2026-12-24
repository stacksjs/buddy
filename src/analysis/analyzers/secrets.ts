import type { ReviewFinding } from '../../review/findings'
import type { Analyzer } from '../types'
import { resolve } from 'node:path'

/** A credential shape worth blocking a commit over. */
interface SecretRule {
  id: string
  /** Matches the credential; its `value` group is the part that is secret, when that is not all of it */
  pattern: RegExp
  description: string
}

/**
 * Credential shapes with low false-positive rates.
 *
 * Deliberately narrow: a secret scanner that cries wolf gets muted, and a
 * muted scanner catches nothing. Broad entropy heuristics are left out for
 * that reason — these are patterns that are almost never anything else.
 */
export const SECRET_RULES: SecretRule[] = [
  { id: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, description: 'AWS access key ID' },
  { id: 'aws-secret-key', pattern: /aws_?secret_?(?:access_?)?key["']?\s*[=:]\s*["']?(?<value>[A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gi, description: 'AWS secret access key' },
  { id: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{22,})\b/g, description: 'GitHub token' },
  { id: 'gitlab-token', pattern: /\bglpat-[\w-]{20,}/g, description: 'GitLab token' },
  { id: 'anthropic-key', pattern: /\bsk-ant-[\w-]{20,}/g, description: 'Anthropic API key' },
  // The classic form has no separators. Allowing them matched CSS class names.
  { id: 'openai-key', pattern: /\bsk-(?:(?:proj|svcacct|admin)-[\w-]{40,}|[A-Za-z0-9]{40,}\b)/g, description: 'OpenAI API key' },
  { id: 'openrouter-key', pattern: /\bsk-or-v1-[0-9a-f]{64}\b/g, description: 'OpenRouter API key' },
  { id: 'stripe-live-key', pattern: /\b[rs]k_live_[A-Za-z0-9]{24,}\b/g, description: 'Stripe live key' },
  { id: 'google-key', pattern: /\bAIza[\w-]{35}(?![\w-])/g, description: 'Google API key' },
  { id: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, description: 'Slack token' },
  { id: 'slack-webhook', pattern: /\bhooks\.slack\.com\/services\/(?<value>T\w{6,}\/B\w{6,}\/\w{16,})/g, description: 'Slack webhook URL' },
  { id: 'discord-webhook', pattern: /\bdiscord(?:app)?\.com\/api\/webhooks\/\d{15,}\/(?<value>[\w-]{40,})/g, description: 'Discord webhook URL' },
  { id: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g, description: 'npm access token' },
  // A host without a dot is a container or this machine, whose password is no secret.
  { id: 'database-url', pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:@/"'`]*:(?<value>[^\s@/"'`]{6,})@(?!127\.|0\.0\.0\.0|(?:[\w-]+\.)*(?:example|localhost|local|test)\b)[\w-]+\.[\w.-]+/g, description: 'database password' },
]

/** The first line of a private key. */
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----(?<rest>.*)/

/** What follows it when the key is there too, and the line is not only looking for one. */
const KEY_BODY = /^(?:\\r|\\n|[\s"'`+,|>])*(?:[A-Za-z0-9+/=]{32}|Proc-Type:)/

/** Longest stretch without a line break that is looked at in one go. */
const MAX_LINE_LENGTH = 1_048_576

/** How much of a cut line is looked at again with what follows, so that no credential is split. */
const LINE_OVERLAP = 1024

/** Files that usually hold examples rather than live credentials. */
const EXAMPLE_PATH = /(?:^|\/)(?:[^/]+\.(?:example|sample|template|dist)$|(?:.*\/)?(?:[\w-]*fixtures?|__(?:mocks|fixtures|snapshots)__)\/)/

/** Values that say themselves that they are not a credential, or that name where one comes from. */
const PLACEHOLDER = /placeholder|dummy|fake|example|redacted|change_?me|password|x{4,}|\*{3,}|your[_-]|0123456789|1234567890|abcdefgh|^(?:\$|<|\{|%)/i

/** Different characters a long generated value has at the very least. */
const MIN_DISTINCT_CHARACTERS = 8

/** Marks a line somebody has looked at. */
const IGNORE_MARKER = 'buddy:ignore-secret'

/** Read a text file line by line, however large it is. Yields nothing for a binary one. */
async function* linesOf(path: string): AsyncGenerator<{ number: number, text: string }> {
  let decoder: TextDecoder | undefined
  let rest = ''
  let number = 1

  for await (const chunk of Bun.file(path).stream()) {
    if (!decoder) {
      const isUtf16 = chunk[0] === 0xFF && chunk[1] === 0xFE
      if (!isUtf16 && chunk.subarray(0, 8192).includes(0))
        return
      decoder = new TextDecoder(isUtf16 ? 'utf-16le' : 'utf-8')
    }
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n')
    rest = lines.pop()!
    for (const text of lines)
      yield { number: number++, text }
    if (rest.length > MAX_LINE_LENGTH) {
      yield { number, text: rest }
      rest = rest.slice(-LINE_OVERLAP)
    }
  }
  yield { number, text: rest }
}

/** Whether a match could be a credential somebody uses. */
function isLikelyLive(value: string): boolean {
  return !PLACEHOLDER.test(value) && new Set(value).size >= Math.min(MIN_DISTINCT_CHARACTERS, value.length / 2)
}

/**
 * Native secret scanner.
 *
 * Runs with no external tool and no API key, which makes it the one analyzer
 * guaranteed to be available — a committed credential is the finding least
 * affordable to miss because a toolchain was absent.
 */
export const secretsAnalyzer: Analyzer = {
  name: 'secret-scan',
  filePatterns: ['**/*'],

  async available(): Promise<boolean> {
    return true
  },

  async run(files: string[], root: string): Promise<ReviewFinding[]> {
    const findings = new Map<string, ReviewFinding>()

    for (const path of files) {
      const fullPath = resolve(root, path)
      if (!(await Bun.file(fullPath).exists()))
        continue

      const isExample = EXAMPLE_PATH.test(path)
      const report = (line: number, id: string, description: string): void => {
        findings.set(`${path}:${line}:${id}`, {
          path,
          line,
          severity: isExample ? 'minor' : 'critical',
          category: id,
          // The matched value is never echoed back — a finding that quotes
          // the credential copies it into the PR thread.
          message: `Possible ${description} committed to the repository. `
            + 'If this is a live credential, rotate it — removing the line does not '
            + 'remove it from git history. '
            + `If it is not one, say so with \`${IGNORE_MARKER}\` on this line.`,
          tool: 'secret-scan',
        })
      }

      let keyLine: number | undefined
      for await (const { number, text } of linesOf(fullPath)) {
        if (keyLine !== undefined && KEY_BODY.test(text))
          report(keyLine, 'private-key', 'private key')
        keyLine = undefined

        if (text.includes(IGNORE_MARKER))
          continue

        const rest = PRIVATE_KEY.exec(text)?.groups?.rest
        if (rest !== undefined && KEY_BODY.test(rest))
          report(number, 'private-key', 'private key')
        else if (rest !== undefined)
          keyLine = number

        for (const { id, pattern, description } of SECRET_RULES) {
          for (const match of text.matchAll(pattern)) {
            if (isLikelyLive(match.groups?.value ?? match[0]))
              report(number, id, description)
          }
        }
      }
    }

    return [...findings.values()]
  },
}
