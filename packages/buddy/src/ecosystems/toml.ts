/** One table of a TOML file, located so that it can be edited in place. */
export interface TomlTable {
  /** The header's keys: `[target.'cfg(unix)'.dependencies]` has three */
  path: string[]
  /** Where the lines after the header start and end */
  start: number
  end: number
}

const HEADER = /^[ \t]*\[{1,2}((?:"(?:\\.|[^"\\\n])*"|'[^'\n]*'|[^[\]"'\n#])+)\]{1,2}[ \t]*(?:#.*)?$/gm
const KEY = /"((?:\\.|[^"\\])*)"|'([^']*)'|([\w-]+)/g

/**
 * Locate the tables of a TOML file.
 *
 * Not a TOML parser: an update has to keep the file's exact formatting, which
 * parsing and serializing would not.
 *
 * @param content - The file
 * @returns Tables in file order, starting with the unnamed one
 */
export function tomlTables(content: string): TomlTable[] {
  const headers = [...content.matchAll(HEADER)]
  return [
    { path: [], start: 0, end: headers[0]?.index ?? content.length },
    ...headers.map((header, index) => ({
      path: [...header[1]!.matchAll(KEY)].map(key => key[1] ?? key[2] ?? key[3]!),
      start: header.index + header[0].length,
      end: headers[index + 1]?.index ?? content.length,
    })),
  ]
}

/** A string value on a line of its own, such as `version = "1.0"`. */
export function tomlString(body: string, key: string): string | undefined {
  return new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*["']([^"'\\n]+)["']`, 'm').exec(body)?.[1]
}

/** Replace the `version` of every table that `matches`, where it is exactly `current`. */
export function replaceTableVersion(
  content: string,
  matches: (table: TomlTable, body: string) => boolean,
  current: string,
  replacement: string,
): string {
  // From the end, so that earlier positions stay valid.
  return tomlTables(content).toReversed().reduce((text, table) => {
    const body = text.slice(table.start, table.end)
    if (!matches(table, body) || tomlString(body, 'version') !== current)
      return text
    const edited = body.replace(/^([ \t]*version[ \t]*=[ \t]*["'])[^"'\n]+/m, (_, prefix: string) => `${prefix}${replacement}`)
    return `${text.slice(0, table.start)}${edited}${text.slice(table.end)}`
  }, content)
}
