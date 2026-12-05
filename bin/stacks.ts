#!/usr/bin/env bun

import process from 'node:process'
import { runStacks } from '../src/stacks-cli'

if (import.meta.main)
  runStacks(process.argv.slice(2))
