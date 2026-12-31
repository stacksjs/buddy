/** One clause of a comma-separated constraint. */
interface Clause {
  /** Text before the version, operator and spacing included */
  prefix: string
  operator: string
  version: string
  suffix: string
}

const CLAUSE = /^(\s*(~=|~>|===|==|!=|<=|>=|<|>|=|\^|~)?\s*)([^\s<>=!~^]+)(\s*)$/

/** Operators that rule versions out rather than name the one in use. */
const LIMITS = new Set(['<', '<=', '!='])

/** Operators whose reach depends on how many components were written. */
const COMPATIBLE = new Set(['~=', '~>'])

function parseClauses(constraint: string): Clause[] | null {
  const clauses: Clause[] = []
  for (const part of constraint.split(',')) {
    const match = CLAUSE.exec(part)
    if (!match)
      return null
    clauses.push({ prefix: match[1]!, operator: match[2] ?? '', version: match[3]!, suffix: match[4]! })
  }
  return clauses
}

/**
 * The version a constraint starts from, which is the conventional reading of
 * what a repository is on.
 *
 * @param constraint - Constraint such as `<3.0,>=2.1`
 * @returns The floor, or `null` when the constraint only excludes versions
 */
export function floorOf(constraint: string): string | null {
  const floor = parseClauses(constraint)?.find(({ operator }) => !LIMITS.has(operator))
  return floor ? /\d[\w.!+-]*/.exec(floor.version)?.[0].replace(/\.$/, '') ?? null : null
}

function release(version: string): number[] {
  return (/\d+(?:\.\d+)*/.exec(version)?.[0] ?? '0').split('.').map(Number)
}

/** Write a version with as many components as the constraint had. */
export function atPrecision(written: string, version: string): string {
  const parts = release(version)
  return written.split('.').map((part, index) => /^v?\d/.test(part) ? parts[index] ?? 0 : part).join('.')
}

/** Move an exclusive ceiling past a version, at the boundary it was drawn on. */
function raiseCeiling(ceiling: string, version: string): string {
  const bound = release(ceiling)
  const parts = release(version)
  // `<3.0` caps a major line, `<2.5` a minor one, `<2.5.1` a patch.
  const boundary = Math.max(bound.findLastIndex(part => part > 0), 0)
  return bound
    .map((_, index) => index < boundary ? parts[index] ?? 0 : index === boundary ? (parts[index] ?? 0) + 1 : 0)
    .join('.')
}

/** Whether an excluded version, wildcards included, covers this one. */
function excludes(excluded: string, version: string, compare: (a: string, b: string) => number): boolean {
  return excluded.endsWith('.*')
    ? atPrecision(excluded, version) === excluded
    : compare(excluded, version) === 0
}

/**
 * Rewrite a constraint so it adopts a new version, keeping its shape.
 *
 * Every clause has to hold for the constraint to be satisfiable, so the floor
 * and the cap move together: `>=2.0,<3.0` adopting 3.1 becomes `>=3.1,<4.0`,
 * where raising the floor alone would leave a range nothing satisfies.
 *
 * @param constraint - Constraint exactly as declared
 * @param version - Exact version to adopt
 * @param compare - The ecosystem's version ordering
 * @returns The new constraint, or `null` when nothing would change or the
 * constraint cannot admit the version
 * @example
 * ```ts
 * rewriteConstraint('~> 7.0', '7.1.3', compareNumeric) // '~> 7.1'
 * ```
 */
export function rewriteConstraint(
  constraint: string,
  version: string,
  compare: (a: string, b: string) => number,
): string | null {
  const clauses = parseClauses(constraint)
  if (!clauses?.some(({ operator }) => !LIMITS.has(operator)))
    return null
  if (clauses.some(clause => clause.operator === '!=' && excludes(clause.version, version, compare)))
    return null

  const rewritten = clauses.map(({ prefix, operator, version: declared, suffix }) => {
    if (operator === '!=')
      return `${prefix}${declared}${suffix}`
    if (operator === '<')
      return `${prefix}${compare(version, declared) < 0 ? declared : raiseCeiling(declared, version)}${suffix}`
    if (operator === '<=')
      return `${prefix}${compare(version, declared) <= 0 ? declared : version}${suffix}`
    // `~1.2` reaches as far as `~=1.2` does; `~1.4.7` would reach less far.
    const isPartialTilde = operator === '~' && /^v?\d+(?:\.\d+)?$/.test(declared)
    if (/[*x]$/i.test(declared) || COMPATIBLE.has(operator) || isPartialTilde)
      return `${prefix}${atPrecision(declared, version)}${suffix}`
    // `>2.0` would exclude the very version being proposed.
    return `${operator === '>' ? prefix.replace('>', '>=') : prefix}${version}${suffix}`
  }).join(',')

  return rewritten === constraint ? null : rewritten
}
