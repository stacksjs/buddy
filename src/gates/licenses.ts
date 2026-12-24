/**
 * Whether an allowlist accepts a license.
 *
 * Packages publish SPDX expressions, not single names: `(MIT OR CC0-1.0)`
 * offers a choice, so one allowed option is enough, while `MIT AND Zlib`
 * imposes both. `AND` binds tighter than `OR`, as SPDX specifies.
 *
 * An allowlist entry may itself be an expression or a non-SPDX name, which
 * then has to match in full.
 *
 * @param license - License expression as the registry reports it
 * @param allowlist - Accepted license identifiers
 * @returns Whether the expression can be satisfied by allowed licenses alone
 * @example
 * ```ts
 * isLicenseAllowed('(MIT OR GPL-3.0-only)', ['MIT']) // true
 * isLicenseAllowed('MIT AND GPL-3.0-only', ['MIT']) // false
 * ```
 */
export function isLicenseAllowed(license: string, allowlist: readonly string[]): boolean {
  const allowed = new Set(allowlist.map(normalize))
  if (allowed.has(normalize(license)))
    return true

  const tokens = license.match(/[()]|[^\s()]+/g) ?? []
  let position = 0

  const isNext = (word: string): boolean => tokens[position]?.toUpperCase() === word

  function either(): boolean {
    let result = both()
    while (isNext('OR')) {
      position++
      // Evaluated before combining, so the right side is always consumed.
      const right = both()
      result = result || right
    }
    return result
  }

  function both(): boolean {
    let result = single()
    while (isNext('AND')) {
      position++
      const right = single()
      result = result && right
    }
    return result
  }

  function single(): boolean {
    if (isNext('(')) {
      position++
      const result = either()
      if (!isNext(')'))
        return false
      position++
      return result
    }

    const identifier = tokens[position++]
    if (!identifier)
      return false
    if (!isNext('WITH'))
      return allowed.has(normalize(identifier))

    // An exception only ever grants more, so the license it modifies decides.
    position += 2
    return allowed.has(normalize(identifier))
  }

  const result = either()
  // Leftover words mean this is prose rather than an expression, and only the
  // exact match above can accept that.
  return result && position === tokens.length
}

function normalize(license: string): string {
  return license.trim().replace(/\s+/g, ' ').toLowerCase()
}
