/** Whether the Claude executable that comes with the Agent SDK is installed. */
function bundled(): boolean {
  try {
    import.meta.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`)
    return true
  }
  catch { return false }
}

/**
 * The Claude Code to run: the account's own, else the one that comes with the
 * SDK, else the one on PATH. The installed app does not carry the SDK's.
 */
export function claudeExecutable(configured: string | undefined, hasBundled = bundled, find = Bun.which): string | undefined {
  return configured ?? (hasBundled() ? undefined : find('claude') ?? undefined)
}
