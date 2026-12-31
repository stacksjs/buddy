/**
 * Environment variable lookup for Buddy, with backward-compatible fallback to
 * the legacy `HARNESS_*` prefix.
 *
 * Callers pass the unprefixed variable suffix (e.g. `'PORT'`, `'DATA_DIR'`).
 * `BUDDY_<SUFFIX>` always takes precedence when set to a non-empty value, and
 * `HARNESS_<SUFFIX>` is consulted only when the Buddy variable is unset.
 */
export function buddyEnv(
  suffix: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const normalized = suffix.replace(/^(?:BUDDY_|HARNESS_)/, '')
  const primary = env[`BUDDY_${normalized}`]
  if (primary !== undefined && primary !== '') return primary
  const legacy = env[`HARNESS_${normalized}`]
  if (legacy !== undefined && legacy !== '') return legacy
  return undefined
}
