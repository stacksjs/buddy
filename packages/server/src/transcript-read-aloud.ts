/**
 * Read replies aloud (#35910, #61559, #66197) and copy Markdown tables as
 * rendered SVG images (#43435), synced with T3 Code v0.1.18/v0.1.19.
 */

export interface SpeechSegment {
  index: number
  text: string
  start: number
  end: number
}

/**
 * Convert an assistant Markdown reply into clean spoken segments.
 * Code blocks become concise announcements and bare file paths are spoken
 * naturally as filenames (#61559).
 */
export function prepareReadAloudSegments(markdown: string): SpeechSegment[] {
  const text = markdown
    // Replace fenced code blocks with a brief spoken summary.
    .replace(/```([a-z0-9_-]*)\n[\s\S]*?```/gi, (_, lang: string) =>
      lang ? ` Code block in ${lang}. ` : ' Code block. ')
    // Unwrap Markdown links to their visible label.
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    // Speak bare workspace file paths by basename so long paths are readable aloud (#61559).
    .replace(/(^|\s)(?:\.?\/)?(?:[a-z0-9_.-]+\/)+([a-z0-9_.-]+\.[a-z0-9]{1,8})\b/gi, (_, lead: string, file: string) =>
      `${lead}file ${file}`)
    // Strip inline code ticks, emphasis markers, and heading hashes.
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*~]+/g, '')
    // An underscore inside a name is part of the name.
    .replace(/(^|[^\p{L}\p{N}_])_+|_+(?![\p{L}\p{N}_])/gu, '$1')
    .replace(/\s+/g, ' ')
    .trim()

  if (!text) return []

  const segments: SpeechSegment[] = []
  let cursor = 0
  const parts = text.split(/(?<=[.!?])\s+/)
  for (const part of parts) {
    const clean = part.trim()
    if (!clean) continue
    const start = text.indexOf(clean, cursor)
    const end = start + clean.length
    segments.push({ index: segments.length, text: clean, start, end })
    cursor = end
  }
  return segments
}
