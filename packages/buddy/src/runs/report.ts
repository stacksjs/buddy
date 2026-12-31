interface Finding {
  location: string
  severity: string
  category: string
  description: string
}

export interface ReviewReport {
  summary: string
  effort: string
  counts: string
  findings: Finding[]
  walkthrough: Array<{ path: string, description: string }>
  omitted: string[]
}

/** Read Buddy's saved PR review format while keeping the original log available. */
export function reviewReport(output: string): ReviewReport | null {
  const review = output.match(/^## 🔍 Review\n\n([\s\S]*?)\n\n\*\*Review effort:\*\*[^\n]*?\((\d\/5)\)\n\n\*\*Findings:\*\* ([^\n]+)([\s\S]*)/m)
  if (!review) return null
  const [, summary, effort, counts, rest] = review
  const content = rest.split(/\nFix preview[: ]|\n[^\n]*(?:Would post|Posted) \d+(?: static-analysis)? finding\(s\)\.|\n[^\n]*Reviewed — /, 1)[0]
  const walkthrough = content.match(/<details><summary>Walkthrough<\/summary>([\s\S]*?)<\/details>/)?.[1] ?? ''
  const omitted = content.match(/<details><summary>\d+ file\(s\) not reviewed<\/summary>([\s\S]*?)<\/details>/)?.[1] ?? ''
  const comments = content.split(/<!-- buddy:review v\d+[\s\S]*?-->/, 2)[1] ?? ''
  const anchors = [...comments.matchAll(/^([^\n]+:\d+)\n\*\*[^\n]*?\b(critical|major|minor|nit)\*\* · `([^`]+)`[^\n]*\n\n/gm)]
  const unescapeCell = (value: string) => value.replaceAll('\\|', '|').replaceAll('#\u200B', '#')
  const findingCount = counts.match(/^(\d+) \(([^)]+)\)/)
  return {
    summary: summary.trim(),
    effort,
    counts: findingCount ? `${findingCount[1]} ${findingCount[1] === '1' ? 'finding' : 'findings'} · ${findingCount[2]}` : 'No findings',
    findings: anchors.map(([header, location, severity, category], index) => ({
      location, severity, category,
      description: comments.slice(anchors[index].index + header.length, anchors[index + 1]?.index)
        .split(/\n`{3,}suggestion\n|\nSuggested replacement:/, 1)[0].trim(),
    })),
    walkthrough: [...walkthrough.matchAll(/^\| `([^`]+)` \| (.+) \|$/gm)].map(([, path, description]) => ({ path: unescapeCell(path), description: unescapeCell(description) })),
    omitted: [...omitted.matchAll(/^- `([^`]+)`$/gm)].map(([, path]) => unescapeCell(path)),
  }
}

export function testResultLabel(status: string, output: string): string {
  if (status === 'running') return 'Running tests…'
  if (status === 'failed') return 'Tests failed'
  if (status === 'passed') {
    const count = output.match(/^\s*(\d+) pass\s*$/m)?.[1]
    return count ? `${count} ${count === '1' ? 'test' : 'tests'} passed` : 'Tests passed'
  }
  return 'Tests not run'
}
