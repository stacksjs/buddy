/**
 * How a message names a secret that was saved to a private file on the host.
 *
 * Adapted from T3 Code pull request #60929 (MIT).
 */

/** What the message carries in place of the secret. The path is all the agent needs. */
export function secretMention(name: string, file: string): string {
  return `${name} (saved in \`${file}\`; read it inside commands and never print it)`
}

const mention = /\b([A-Za-z_][A-Za-z0-9_]{0,63}) \(saved in `[^`\r\n]+\.harness-secrets[\\/]files[\\/][0-9a-f]{32}`; read it inside commands and never print it\)/gu

export function mentionedSecrets(text: string): string[] {
  return text.includes('never print it)') ? Array.from(text.matchAll(mention), match => match[1]!) : []
}

/** A sent message as people read it: names without the file path. The stored prompt keeps the path. */
export function hideSecretFiles(text: string): string {
  return text.includes('never print it)') ? text.replace(mention, '$1 (secret)') : text
}
