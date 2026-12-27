/**
 * The Craft program of one exact version, from Craft's own release.
 *
 * The app has to carry the Craft that `package.json` names. A Craft installed on
 * the computer can be older, and a release runner has none.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

interface CraftOptions {
  version: string
  arch: string
  /** Where unpacked versions are kept. */
  directory: string
  download?: (url: string) => Promise<Response>
}

/** The path of the window-only `craft-webview`, downloaded and checked if it is not there yet. */
export async function installCraft({ version, arch, directory, download = fetch }: CraftOptions): Promise<string> {
  const name = `craft-darwin-${arch}.zip`
  const target = join(directory, `craft-${version}-${arch}`)
  const program = join(target, 'craft-webview')
  if (existsSync(program)) return program

  const read = async (file: string): Promise<Response> => {
    const response = await download(`https://github.com/craft-native/craft/releases/download/v${version}/${file}`)
    if (!response.ok) throw new Error(`Craft ${version} has no ${file} (HTTP ${response.status}).`)
    return response
  }
  const { assets } = await (await read('release-manifest.json')).json() as { assets: { name: string, sha256: string }[] }
  const expected = assets.find(asset => asset.name === name)?.sha256
  const archive = new Uint8Array(await (await read(name)).arrayBuffer())
  if (!expected || createHash('sha256').update(archive).digest('hex') !== expected)
    throw new Error(`${name} of Craft ${version} does not match its published checksum.`)

  // Unpacked aside and moved in whole, so a stopped run leaves nothing half done.
  const pending = `${target}.${process.pid}`
  rmSync(pending, { recursive: true, force: true })
  mkdirSync(pending, { recursive: true })
  try {
    writeFileSync(join(pending, name), archive)
    const { exitCode } = Bun.spawnSync(['unzip', '-q', name, 'craft-webview'], { cwd: pending, stdio: ['ignore', 'inherit', 'inherit'] })
    if (exitCode !== 0) throw new Error(`Could not unpack ${name}.`)
    rmSync(join(pending, name))
    renameSync(pending, target)
  }
  finally { rmSync(pending, { recursive: true, force: true }) }
  return program
}
