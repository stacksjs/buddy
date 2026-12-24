#!/usr/bin/env bun

import process from 'node:process'
import { runStacks, stacksArgs } from '../src/stacks-cli'

export async function main(): Promise<void> {
  const args = stacksArgs(process.argv.slice(2))
  if (args) {
    runStacks(args)
    return
  }

  const cli = await import('./cli')
  await cli.main(process.argv.slice(2))
}

if (import.meta.main)
  await main()
