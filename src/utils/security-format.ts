import type { PackageUpdate, SecurityAdvisory, VulnerabilityAuditReport, VulnerableDependency } from '../types'
import { posix } from 'node:path'
import { planSecurityOverrides, writeWorkspaceOverrides } from '../services/security-overrides'
import { BUDDY_REPOSITORY_URL, getGitHubAdvisoryUrl } from './endpoints'

/** Badge per advisory severity, so scanning the table conveys urgency. */
const SEVERITY_BADGE: Record<string, string> = {
  critical: '🔴 Critical',
  high: '🟠 High',
  moderate: '🟡 Moderate',
  low: '⚪ Low',
}

const SARIF_LEVEL: Record<string, 'error' | 'warning' | 'note'> = {
  critical: 'error',
  high: 'error',
  moderate: 'warning',
  low: 'note',
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/`/g, '\\`').replace(/\s*[\r\n]+\s*/g, ' ').trim()
}

function isSafeHttpUrl(url: string | undefined): url is string {
  if (!url)
    return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  }
  catch {
    return false
  }
}

/** The npm overrides that fix transitive vulnerabilities, each within the major that is installed. */
export function buildSuggestedOverrides(vulnerabilities: readonly VulnerableDependency[]): Record<string, string> {
  const { overrides } = planSecurityOverrides(vulnerabilities.filter(({ name }) => !['__proto__', 'constructor', 'prototype'].includes(name)))
  return Object.fromEntries(overrides.map(({ key, range }) => [key, range]))
}

/** What to add, and where, to override the vulnerable packages of a report. */
export interface OverrideSnippet {
  file: string
  language: 'json' | 'yaml'
  text: string
}

/**
 * Write out the overrides an audit suggests, for the files they belong in.
 *
 * @param vulnerabilities - Findings of an audit
 * @returns One snippet per file, empty when no override helps
 */
export function overrideSnippets(vulnerabilities: readonly VulnerableDependency[]): OverrideSnippet[] {
  const overrides = vulnerabilities.flatMap(({ file, override }) => override ? [{ ...override, file: posix.join(posix.dirname(file), override.file) }] : [])
  return [...Map.groupBy(overrides, ({ file }) => file)].map(([file, entries]) => {
    const ranges = Object.fromEntries(entries.map(({ key, range }) => [key, range]))
    if (!file.endsWith('.json'))
      return { file, language: 'yaml', text: writeWorkspaceOverrides('', ranges).trimEnd() }
    const nested = entries[0]!.field.split('.').reduceRight<unknown>((value, name) => ({ [name]: value }), ranges)
    return { file, language: 'json', text: JSON.stringify(nested, null, 2) }
  })
}

/** The suggested overrides as a collapsed Markdown section, empty when there are none. */
export function formatOverrideSuggestions(vulnerabilities: readonly VulnerableDependency[]): string {
  const snippets = overrideSnippets(vulnerabilities)
  if (snippets.length === 0)
    return ''
  const blocks = snippets.map(({ file, language, text }) => `In \`${file}\`:\n\n\`\`\`${language}\n${text}\n\`\`\`\n\n`).join('')
  const isAtRoot = snippets.some(({ file }) => !file.includes('/'))
  const hint = isAtRoot ? 'Or run `buddy audit --fix` to apply those of the root project automatically.\n' : ''
  return `<details>\n<summary>Suggested overrides for transitive dependencies</summary>\n\n${blocks}${hint}</details>\n\n`
}

function formatAdvisoryIdentifiers(advisory: SecurityAdvisory): string {
  const primaryUrl = advisory.ghsaUrl ?? advisory.url
  const safeId = escapeTableCell(advisory.id)
  const primaryLink = isSafeHttpUrl(primaryUrl) ? `[${safeId}](${primaryUrl})` : safeId
  if (advisory.aliases.length === 0)
    return primaryLink

  const formattedAliases = advisory.aliases.map((alias) => {
    const safeAlias = escapeTableCell(alias)
    if (alias.startsWith('CVE-'))
      return `[${safeAlias}](https://nvd.nist.gov/vuln/detail/${encodeURIComponent(alias)})`
    if (alias.startsWith('GHSA-'))
      return `[${safeAlias}](${getGitHubAdvisoryUrl(alias)})`
    return safeAlias
  })
  return `${primaryLink} (${formattedAliases.join(', ')})`
}

/**
 * Render the vulnerability section for updates that resolve known advisories.
 *
 * Lives in its own module because both the PR generator and the plain-text
 * body formatter need it, and importing one from the other would close a
 * cycle.
 */
export function formatSecurityAdvisorySection(updates: readonly PackageUpdate[]): string {
  const affected = updates.filter(update => (update.securityAdvisories?.length ?? 0) > 0)
  if (affected.length === 0)
    return ''

  const advisoryCount = affected.reduce((sum, update) => sum + (update.securityAdvisories?.length ?? 0), 0)

  let section = `## 🔒 Security Advisories\n\n`
  section += `This PR resolves ${advisoryCount} known ${advisoryCount === 1 ? 'vulnerability' : 'vulnerabilities'} `
  section += `across ${affected.length} ${affected.length === 1 ? 'package' : 'packages'}.\n\n`
  section += `| Package | Severity | CVSS | Advisory | Fixed in | Summary |\n`
  section += `|---|---|---|---|---|---|\n`

  for (const update of affected) {
    for (const advisory of update.securityAdvisories ?? []) {
      const severity = SEVERITY_BADGE[advisory.severity] ?? advisory.severity
      const cvss = advisory.cvssScore !== undefined ? `\`${advisory.cvssScore.toFixed(1)}\`` : '-'
      const primaryUrl = advisory.ghsaUrl ?? advisory.url
      const safeId = escapeTableCell(advisory.id)
      const link = isSafeHttpUrl(primaryUrl) ? `[${safeId}](${primaryUrl})` : safeId
      const aliases = advisory.aliases.length > 0 ? ` (${advisory.aliases.map(escapeTableCell).join(', ')})` : ''
      const summary = escapeTableCell(advisory.summary)
      const fixed = escapeTableCell(advisory.fixedVersion ?? 'n/a')
      section += `| \`${escapeTableCell(update.name)}\` | ${severity} | ${cvss} | ${link}${aliases} | \`${fixed}\` | ${summary} |\n`
    }
  }

  return `${section}\n`
}

/** Say which packages an audit had no answer for, so that it does not read as a clean one. */
function uncheckedNote(names: string[]): string {
  const shown = names.slice(0, 20).join(', ')
  const rest = names.length > 20 ? ` and ${names.length - 20} more` : ''
  return `⚠️ Not checked, because no lockfile or version says which release is used, or they are private: ${shown}${rest}`
}

/**
 * Render a Dependabot-grade+ terminal audit report with severity summary,
 * direct vs. transitive paths, CVSS scores, CWEs, affected ranges, patched
 * versions, clickable URLs, and copy-pasteable remediation.
 */
export function formatAuditPretty(report: VulnerabilityAuditReport): string {
  const { summary, vulnerabilities } = report
  const lines: string[] = []

  if (summary.totalVulnerabilities === 0) {
    lines.push(`✅ No known vulnerabilities found across ${summary.scannedPackages} scanned package(s).`)
    if (summary.scannedLockfiles.length > 0)
      lines.push(`   Lockfiles checked: ${summary.scannedLockfiles.join(', ')}`)
    if (summary.uncheckedPackages?.length)
      lines.push(`   ${uncheckedNote(summary.uncheckedPackages)}`)
    return `${lines.join('\n')}\n`
  }

  const breakdown = [
    summary.critical > 0 ? `${summary.critical} critical` : null,
    summary.high > 0 ? `${summary.high} high` : null,
    summary.moderate > 0 ? `${summary.moderate} moderate` : null,
    summary.low > 0 ? `${summary.low} low` : null,
  ].filter(Boolean).join(', ')

  lines.push(
    `🔒 Buddy found ${summary.totalVulnerabilities} ${summary.totalVulnerabilities === 1 ? 'vulnerability' : 'vulnerabilities'} (${breakdown}) across ${summary.vulnerablePackages} ${summary.vulnerablePackages === 1 ? 'package' : 'packages'} (${summary.directPackages} direct, ${summary.transitivePackages} transitive)`,
  )
  lines.push(
    `   Scanned ${summary.scannedPackages} packages${summary.scannedLockfiles.length > 0 ? ` (${summary.scannedLockfiles.join(', ')})` : ''} | ${summary.fixableVulnerabilities} fixable, ${summary.unfixableVulnerabilities} unfixable`,
  )
  if (summary.uncheckedPackages?.length)
    lines.push(`   ${uncheckedNote(summary.uncheckedPackages)}`)
  lines.push('')

  for (const vuln of vulnerabilities) {
    const scopeTag = vuln.isTransitive ? 'transitive' : 'direct'
    lines.push(`  ${vuln.name}@${vuln.currentVersion} [${vuln.ecosystem}, ${scopeTag}] (${vuln.file})`)
    if (vuln.isTransitive && vuln.dependencyPath && vuln.dependencyPath.length > 0)
      lines.push(`    Path:        ${vuln.dependencyPath.join(' -> ')}`)

    for (const adv of vuln.advisories) {
      const badge = SEVERITY_BADGE[adv.severity] ?? adv.severity
      const cvss = adv.cvssScore !== undefined ? ` (CVSS ${adv.cvssScore.toFixed(1)})` : ''
      const aliases = adv.aliases.length > 0 ? ` [${adv.aliases.join(', ')}]` : ''
      const cwes = adv.cweIds && adv.cweIds.length > 0 ? ` {${adv.cweIds.join(', ')}}` : ''
      lines.push(`    ${badge}${cvss}  ${adv.id}${aliases}${cwes}`)
      lines.push(`      Summary:   ${adv.summary.replace(/\s*\n\s*/g, ' ').trim()}`)
      if (adv.vulnerableRange || adv.fixedVersion) {
        const rangePart = adv.vulnerableRange ? `Affected: ${adv.vulnerableRange}` : ''
        const fixedPart = adv.fixedVersion ? `Patched: ${adv.fixedVersion}` : 'Patched: none'
        lines.push(`      Versions:  ${[rangePart, fixedPart].filter(Boolean).join(' | ')}`)
      }
      const advisoryLink = adv.ghsaUrl ?? adv.url
      if (advisoryLink)
        lines.push(`      More info: ${advisoryLink}`)
    }

    if (vuln.remediation)
      lines.push(`    Fix:         ${vuln.remediation}`)
    lines.push('')
  }

  for (const { file, text } of overrideSnippets(vulnerabilities))
    lines.push(`Suggested overrides for ${file}${file.includes('/') ? '' : ' (or run `buddy audit --fix`)'}:`, text, '')

  return `${lines.join('\n')}`
}

/**
 * Render a Dependabot-grade+ Markdown report suitable for GitHub Actions
 * `$GITHUB_STEP_SUMMARY`, PR comments, and the Dependency Dashboard.
 */
export function formatAuditMarkdown(report: VulnerabilityAuditReport): string {
  const { summary, vulnerabilities } = report
  const unchecked = summary.uncheckedPackages?.length
    ? `\n${uncheckedNote(summary.uncheckedPackages.map(name => `\`${name}\``))}\n`
    : ''

  if (summary.totalVulnerabilities === 0) {
    const lockNote = summary.scannedLockfiles.length > 0
      ? ` (lockfiles: ${summary.scannedLockfiles.map(f => `\`${f}\``).join(', ')})`
      : ''
    return `## ✅ Dependency Security Audit\n\nNo known vulnerabilities found across **${summary.scannedPackages}** scanned packages${lockNote}.\n${unchecked}`
  }

  const breakdown = [
    summary.critical > 0 ? `🔴 **${summary.critical}** critical` : null,
    summary.high > 0 ? `🟠 **${summary.high}** high` : null,
    summary.moderate > 0 ? `🟡 **${summary.moderate}** moderate` : null,
    summary.low > 0 ? `⚪ **${summary.low}** low` : null,
  ].filter(Boolean).join(' · ')

  let md = `## 🔒 Dependency Security Audit\n\n`
  md += `> [!CAUTION]\n`
  md += `> Found **${summary.totalVulnerabilities}** known ${summary.totalVulnerabilities === 1 ? 'vulnerability' : 'vulnerabilities'} (${breakdown}) across **${summary.vulnerablePackages}** ${summary.vulnerablePackages === 1 ? 'package' : 'packages'} (${summary.directPackages} direct, ${summary.transitivePackages} transitive; ${summary.fixableVulnerabilities} fixable).\n\n`
  md += formatVulnerableDependenciesTable(vulnerabilities)

  md += formatOverrideSuggestions(vulnerabilities)

  return `${md}${unchecked}`
}

/**
 * Shared Dependabot-parity+ Markdown table used by both `buddy audit --format markdown`
 * and the Dependency Dashboard's vulnerable dependencies section.
 */
export function formatVulnerableDependenciesTable(vulnerable: readonly VulnerableDependency[]): string {
  let table = `| Severity | CVSS | Package | Scope / Path | Advisory | Affected | Patched | Summary |\n`
  table += `|----------|------|---------|--------------|----------|----------|---------|---------|\n`

  for (const entry of vulnerable) {
    const scope = entry.isTransitive
      ? (entry.dependencyPath && entry.dependencyPath.length > 0
          ? `transitive via \`${escapeTableCell(entry.dependencyPath.slice(0, -1).join(' -> ') || entry.file)}\``
          : `transitive (\`${escapeTableCell(entry.file)}\`)`)
      : `direct (\`${escapeTableCell(entry.file)}\`)`

    for (const advisory of entry.advisories) {
      const badge = SEVERITY_BADGE[advisory.severity] ?? advisory.severity
      const cvss = advisory.cvssScore !== undefined ? `\`${advisory.cvssScore.toFixed(1)}\`` : '-'
      const ids = formatAdvisoryIdentifiers(advisory)
      const affected = advisory.vulnerableRange ? `\`${escapeTableCell(advisory.vulnerableRange)}\`` : '-'
      const patched = advisory.fixedVersion ? `\`${escapeTableCell(advisory.fixedVersion)}\`` : 'none'
      const summary = escapeTableCell(advisory.summary)
      table += `| ${badge} | ${cvss} | \`${escapeTableCell(entry.name)}@${escapeTableCell(entry.currentVersion)}\` | ${scope} | ${ids} | ${affected} | ${patched} | ${summary} |\n`
    }
  }

  return `${table}\n`
}

/** Structured JSON output for CI scripts and automation. */
export function formatAuditJson(report: VulnerabilityAuditReport): string {
  return `${JSON.stringify(report, null, 2)}\n`
}

/**
 * SARIF 2.1.0 output so GitHub Code Scanning / Security tab can natively
 * ingest Buddy Bot vulnerability findings alongside or instead of Dependabot.
 */
export function formatAuditSarif(report: VulnerabilityAuditReport): string {
  const rulesMap = new Map<string, Record<string, unknown>>()
  const results: Array<Record<string, unknown>> = []

  for (const vuln of report.vulnerabilities) {
    for (const adv of vuln.advisories) {
      const summaryText = adv.summary?.trim() || adv.id
      if (!rulesMap.has(adv.id)) {
        rulesMap.set(adv.id, {
          id: adv.id,
          name: adv.id,
          shortDescription: { text: summaryText },
          fullDescription: { text: summaryText },
          helpUri: adv.ghsaUrl ?? adv.url,
          properties: {
            tags: ['security', 'dependency', vuln.ecosystem, ...(adv.cweIds ?? [])],
            'security-severity': adv.cvssScore !== undefined ? adv.cvssScore.toFixed(1) : (
              adv.severity === 'critical' ? '9.5' : adv.severity === 'high' ? '7.5' : adv.severity === 'moderate' ? '5.0' : '2.5'
            ),
          },
        })
      }

      const pathText = vuln.isTransitive && vuln.dependencyPath && vuln.dependencyPath.length > 0
        ? ` (transitive via ${vuln.dependencyPath.join(' -> ')})`
        : ''
      const fixText = adv.fixedVersion ? ` Patched in ${adv.fixedVersion}.` : ' No patched version published yet.'

      results.push({
        ruleId: adv.id,
        level: SARIF_LEVEL[adv.severity] ?? 'warning',
        message: {
          text: `${vuln.name}@${vuln.currentVersion}${pathText}: ${summaryText}.${fixText}`,
        },
        partialFingerprints: {
          primaryLocationLineHash: `${vuln.ecosystem}:${vuln.name}@${vuln.currentVersion}:${adv.id}:${vuln.file}`,
        },
        locations: [{
          physicalLocation: {
            artifactLocation: {
              uri: encodeURI(vuln.file.replaceAll('\\', '/').replace(/^(?:\/+|\.\/)+/, '')),
            },
            region: { startLine: 1 },
          },
        }],
      })
    }
  }

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'Buddy Bot Security Audit',
          informationUri: BUDDY_REPOSITORY_URL,
          rules: [...rulesMap.values()],
        },
      },
      results,
    }],
  }

  return `${JSON.stringify(sarif, null, 2)}\n`
}

/**
 * Render vulnerability audit findings as GitHub Actions workflow annotations
 * (`::error` / `::warning`) so CI jobs surface vulnerable dependencies inline.
 */
export function formatAuditGitHubAnnotations(report: VulnerabilityAuditReport): string {
  const escapeProp = (value: string): string => value
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/:/g, '%3A')
    .replace(/,/g, '%2C')

  const escapeMsg = (value: string): string => value
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')

  const lines: string[] = []
  for (const vuln of report.vulnerabilities) {
    for (const adv of vuln.advisories) {
      const level = adv.severity === 'critical' || adv.severity === 'high' ? 'error' : 'warning'
      const via = vuln.isTransitive && vuln.dependencyPath?.length
        ? ` (transitive via ${vuln.dependencyPath.join(' -> ')})`
        : ''
      const fix = adv.fixedVersion ? ` Fixed in ${adv.fixedVersion}.` : ''
      const title = `${adv.id} (${adv.severity.toUpperCase()})`
      const msg = `${vuln.name}@${vuln.currentVersion}${via}: ${adv.summary}.${fix}`
      lines.push(`::${level} file=${escapeProp(vuln.file)},line=1,title=${escapeProp(title)}::${escapeMsg(msg)}`)
    }
  }

  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}
