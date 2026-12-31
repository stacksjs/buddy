import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { dts } from 'bun-plugin-dtsx'

const OUT_DIR = join(import.meta.dir, 'dist')

console.log('Building...')

// Chunk names are content hashes, so a rebuild adds files rather than replacing
// them, and `files: ["dist"]` would publish every chunk ever built here.
await rm(OUT_DIR, { recursive: true, force: true })

const result = await Bun.build({
  entrypoints: ['./src/index.ts', './src/setup.ts', './src/runs/index.ts', './bin/cli.ts', './bin/entry.ts', './bin/stacks.ts'],
  outdir: OUT_DIR,
  format: 'esm',
  target: 'bun',
  minify: true,
  splitting: true,
  sourcemap: 'none',
  plugins: [dts()],
})

if (!result.success) {
  for (const log of result.logs)
    console.error(log)
  process.exit(1)
}

console.log('Built')
