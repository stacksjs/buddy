/**
 * Detect MCP authentication warnings from agent logs or tool errors and build
 * one-click sign-in recovery actions (T3 Code v0.1.18 #39921).
 */

export type McpAuthWarningReason = 'unauthorized' | 'token-expired' | 'missing-secret' | 'consent-required'

export interface McpAuthWarning {
  serverName: string
  reason: McpAuthWarningReason
  message: string
  missingEnvVar?: string
  signInAction: {
    kind: 'oauth' | 'secret-request'
    label: string
    endpoint: string
    serverName: string
  }
}

const MISSING_ENV_RE = /\$\{([A-Z0-9_]+)\}|missing\s+(?:env(?:ironment)?\s+var(?:iable)?|secret|token)\s+['"`]?([A-Z0-9_]+)['"`]?/iu
const EXPIRED_RE = /\b(token\s+expired|expired_token|invalid_grant|re-?authenticate|session\s+expired)\b/iu
const CONSENT_RE = /\b(consent\s+required|interaction_required|login_required|authorization\s+required)\b/iu
const UNAUTH_RE = /\b(401|403|unauthorized|invalid_token|authentication\s+failed|not\s+authenticated|sign\s+in\s+required)\b/iu

export function detectMcpAuthWarning(
  serverName: string,
  diagnosticText: string,
  options: { hasOAuthConfig?: boolean } = {},
): McpAuthWarning | null {
  const cleanServer = serverName.trim()
  const text = diagnosticText.trim()
  if (!cleanServer || !text) return null

  const missingEnv = MISSING_ENV_RE.exec(text)
  if (missingEnv) {
    const varName = (missingEnv[1] ?? missingEnv[2] ?? '').trim()
    return {
      serverName: cleanServer,
      reason: 'missing-secret',
      message: `MCP server "${cleanServer}" is missing credential ${varName || 'token'}.`,
      ...(varName ? { missingEnvVar: varName } : {}),
      signInAction: {
        kind: 'secret-request',
        label: varName ? `Provide ${varName}` : `Configure ${cleanServer} secret`,
        endpoint: '/api/secrets/requests',
        serverName: cleanServer,
      },
    }
  }

  let reason: McpAuthWarningReason | null = null
  if (EXPIRED_RE.test(text)) reason = 'token-expired'
  else if (CONSENT_RE.test(text)) reason = 'consent-required'
  else if (UNAUTH_RE.test(text)) reason = 'unauthorized'

  if (!reason) return null

  const useOAuth = options.hasOAuthConfig !== false
  return {
    serverName: cleanServer,
    reason,
    message: reason === 'token-expired'
      ? `Sign-in for MCP server "${cleanServer}" expired.`
      : `MCP server "${cleanServer}" requires sign-in before tools can run.`,
    signInAction: useOAuth
      ? {
          kind: 'oauth',
          label: `Sign in to ${cleanServer}`,
          endpoint: '/api/mcp/oauth',
          serverName: cleanServer,
        }
      : {
          kind: 'secret-request',
          label: `Update ${cleanServer} credential`,
          endpoint: '/api/secrets/requests',
          serverName: cleanServer,
        },
  }
}
