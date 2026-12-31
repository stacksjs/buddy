export interface DiffLine {
  kind: 'context' | 'addition' | 'deletion'
  text: string
  before: number | null
  after: number | null
  newlineNote?: string
}

/** Pair each contiguous run of removals and additions for a split view. */
export function* splitPatchRows<T extends { kind: string }>(lines: T[]): Generator<[T, null] | [T | null, T]> {
  let index = 0
  while (index < lines.length) {
    const line = lines[index++]!
    if (line.kind !== 'deletion' && line.kind !== 'addition') {
      yield [line, null]
      continue
    }
    const before: T[] = []
    const after: T[] = []
    const add = (change: T) => (change.kind === 'deletion' ? before : after).push(change)
    add(line)
    while (index < lines.length) {
      const change = lines[index]!
      if (change.kind !== 'deletion' && change.kind !== 'addition') break
      add(change)
      index++
    }
    for (let offset = 0; offset < Math.max(before.length, after.length); offset++) {
      const right = after[offset]
      if (right) yield [before[offset] ?? null, right]
      else yield [before[offset]!, null]
    }
  }
}

export interface DiffHunk {
  beforeStart: number
  afterStart: number
  beforeCount: number
  afterCount: number
  beforeObject?: string
  header: string
  lines: DiffLine[]
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const gitEscapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }

function patchPath(header: string): string | undefined {
  const token = header.slice(4).replace(/\t$/u, '')
  if (token === '/dev/null') return undefined
  if (!token.startsWith('"')) return token.slice(2)
  const bytes: number[] = []
  for (const part of token.slice(1, -1).matchAll(/\\([0-7]{3}|.)|([^\\]+)/gu)) {
    const escaped = part[1]
    if (escaped) bytes.push(gitEscapes[escaped] ?? Number.parseInt(escaped, 8))
    else for (const byte of encoder.encode(part[2])) bytes.push(byte)
  }
  return decoder.decode(new Uint8Array(bytes)).slice(2)
}

export function parseWorkspacePatch(patch: string): ReadonlyMap<string, DiffHunk[]> {
  return parsePatch(patch)
}

export function parseFilePatch(patch: string): DiffHunk[] {
  return parsePatch(patch, '').get('') ?? []
}

function parsePatch(patch: string, file?: string): ReadonlyMap<string, DiffHunk[]> {
  const files = new Map<string, DiffHunk[]>()
  let original: string | undefined
  let current = file
  let beforeObject: string | undefined
  let before = 0
  let after = 0
  let hunk: DiffHunk | undefined

  for (const text of patch.split('\n')) {
    if (text.startsWith('diff --git ')) {
      original = undefined
      current = undefined
      beforeObject = undefined
      hunk = undefined
    }
    else if (text.startsWith('@@ ')) {
      const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(text)
      const path = current ?? original
      if (!range || path === undefined) continue
      before = Number(range[1])
      after = Number(range[3])
      hunk = {
        header: text, lines: [], beforeObject, beforeStart: before, afterStart: after,
        beforeCount: Number(range[2] ?? 1), afterCount: Number(range[4] ?? 1),
      }
      const hunks = files.get(path)
      if (hunks) hunks.push(hunk)
      else files.set(path, [hunk])
    }
    else if (!hunk) {
      if (text.startsWith('index ')) beforeObject = /^index ([0-9a-f]{40}(?:[0-9a-f]{24})?)\.\./u.exec(text)?.[1]
      if (text.startsWith('--- ')) original = patchPath(text)
      else if (text.startsWith('+++ ')) current = patchPath(text)
    }
    else {
      switch (text[0]) {
        case ' ': hunk.lines.push({ kind: 'context', before: before++, after: after++, text: text.slice(1) }); break
        case '-': hunk.lines.push({ kind: 'deletion', before: before++, after: null, text: text.slice(1) }); break
        case '+': hunk.lines.push({ kind: 'addition', before: null, after: after++, text: text.slice(1) }); break
        case '\\': {
          const previous = hunk.lines.at(-1)
          if (previous) previous.newlineNote = text.slice(2)
          break
        }
      }
    }
  }

  return files
}
