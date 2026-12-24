import type { CLI } from '@stacksjs/clapp'
import type { CLIOptions } from './shared'
import process from 'node:process'
import { version } from '../../package.json'
import { Logger } from '../../src/utils/logger'

/** Commands that look something up in a registry. */
export function registerPackagesCommands(cli: CLI): void {
  cli
    .command('info <package>', 'Show detailed package information')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--json', 'Output in JSON format')
    .example('buddy info react')
    .example('buddy info react --json')
    .example('buddy info typescript@latest')
    .action(async (packageName: string, options: CLIOptions & { json?: boolean }) => {
      const { RegistryClient } = await import('../../src/registry/registry-client')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()

      try {
        const registryClient = new RegistryClient(process.cwd(), logger, undefined)

        const { lookUpPackage, parsePackageSpec } = await import('../../src/registry/package-lookup')

        // Output raw JSON from bun info, which only knows npm
        if (options.json && !parsePackageSpec(packageName).isComposer) {
          const { spawn } = await import('node:child_process')
          const child = spawn('bun', ['info', packageName, '--json'], {
            stdio: 'inherit',
          })

          child.on('close', (code) => {
            process.exit(code || 0)
          })
          return
        }

        // Get package metadata and display in a nice format
        const found = await lookUpPackage(registryClient, packageName)

        if (!found) {
          logger.error(`Package "${packageName}" not found or failed to fetch metadata`)
          process.exit(1)
        }

        const { metadata, version, versions } = found
        if (options.json) {
          console.log(JSON.stringify({ ...metadata, version, versions }, null, 2))
          return
        }

        console.log(`📦 ${metadata.name}@${version}`)
        if (version !== metadata.latestVersion)
          console.log(`⭐ Latest: ${metadata.latestVersion}`)

        if (metadata.description) {
          console.log(`📝 ${metadata.description}`)
        }

        if (metadata.homepage) {
          console.log(`🌐 ${metadata.homepage}`)
        }

        if (metadata.repository) {
          console.log(`📁 ${metadata.repository}`)
        }

        if (metadata.license) {
          console.log(`⚖️  License: ${metadata.license}`)
        }

        if (metadata.author) {
          console.log(`👤 Author: ${metadata.author}`)
        }

        if (metadata.keywords && metadata.keywords.length > 0) {
          console.log(`🏷️  Keywords: ${metadata.keywords.join(', ')}`)
        }

        const depCounts = {
          deps: Object.keys(metadata.dependencies || {}).length,
          devDeps: Object.keys(metadata.devDependencies || {}).length,
          peerDeps: Object.keys(metadata.peerDependencies || {}).length,
        }

        console.log(`📊 Dependencies: ${depCounts.deps} | Dev: ${depCounts.devDeps} | Peer: ${depCounts.peerDeps}`)

        if (versions.length > 1) {
          console.log(`📈 ${versions.length} versions available`)

          if (options.verbose)
            console.log(`   Latest versions: ${versions.slice(-5).join(', ')}`)
        }
      }
      catch (error) {
        logger.error('Failed to get package info:', error)
        process.exit(1)
      }
    })

  cli
    .command('versions <package>', 'Show all available versions of a package')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--latest <count>', 'Show only the latest N versions', { default: '10' })
    .option('--prerelease', 'Include prereleases such as betas and canaries')
    .example('buddy versions react')
    .example('buddy versions react --latest 5')
    .action(async (packageName: string, options: CLIOptions & { latest?: string, prerelease?: boolean }) => {
      const { RegistryClient } = await import('../../src/registry/registry-client')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()

      try {
        const registryClient = new RegistryClient(process.cwd(), logger, undefined)
        const { isPrereleaseVersion, lookUpPackage, parsePackageSpec } = await import('../../src/registry/package-lookup')
        const found = await lookUpPackage(registryClient, parsePackageSpec(packageName).name)

        if (!found) {
          logger.error(`Package "${packageName}" not found`)
          process.exit(1)
        }

        const { metadata, versions } = found
        const latestCount = Number.parseInt(options.latest || '10', 10)
        if (!Number.isSafeInteger(latestCount) || latestCount < 1) {
          logger.error('❌ Invalid --latest value. Must be a positive integer.')
          process.exit(1)
        }

        console.log(`📦 ${metadata.name} - Available Versions`)
        console.log(`📈 Total: ${versions.length} versions`)
        console.log(`⭐ Latest: ${metadata.latestVersion}`)

        const stable = versions.filter(version => !isPrereleaseVersion(version))
        const listed = options.prerelease || stable.length === 0 ? versions : stable
        if (listed.length > 0) {
          console.log('\n📋 Highest versions:')
          for (const version of listed.slice(-latestCount).reverse())
            console.log(`${version === metadata.latestVersion ? '⭐' : '  '} ${version}`)

          if (listed.length > latestCount)
            console.log(`   ... and ${listed.length - latestCount} lower versions`)
          if (listed.length < versions.length)
            console.log(`   ${versions.length - listed.length} prereleases not shown (--prerelease lists them)`)
        }
      }
      catch (error) {
        logger.error('Failed to get package versions:', error)
        process.exit(1)
      }
    })

  cli
    .command('exists <package>', 'Check if a package exists in the registry')
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy exists react')
    .example('buddy exists nonexistent-package-xyz')
    .action(async (packageName: string, options: CLIOptions) => {
      const { RegistryClient } = await import('../../src/registry/registry-client')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()

      try {
        const registryClient = new RegistryClient(process.cwd(), logger, undefined)
        const { lookUpPackage, parsePackageSpec } = await import('../../src/registry/package-lookup')
        const spec = parsePackageSpec(packageName)
        // Asked first, because it tells a missing package from a silent registry.
        const isKnown = spec.isComposer
          ? await registryClient.composerPackageExists(spec.name)
          : await registryClient.packageExists(spec.name)
        const exists = isKnown && (spec.wanted === undefined || await lookUpPackage(registryClient, packageName) !== null)

        if (exists) {
          console.log(`✅ Package "${packageName}" exists in the registry`)
          process.exit(0)
        }
        else {
          console.log(`❌ Package "${packageName}" does not exist in the registry`)
          process.exit(1)
        }
      }
      catch (error) {
        logger.error('Failed to check package existence:', error)
        process.exit(1)
      }
    })

  cli
    .command('latest <package>', 'Get the latest version of a package')
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy latest react')
    .example('buddy latest @types/node')
    .example('buddy latest next@canary')
    .example('buddy latest laravel/framework')
    .action(async (packageName: string, options: CLIOptions) => {
      const { RegistryClient } = await import('../../src/registry/registry-client')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()

      try {
        const registryClient = new RegistryClient(process.cwd(), logger, undefined)
        const { lookUpPackage } = await import('../../src/registry/package-lookup')
        const found = await lookUpPackage(registryClient, packageName)

        if (found) {
          console.log(`📦 ${found.spec.name}@${found.version}`)
        }
        else {
          logger.error(`Package "${packageName}" not found`)
          process.exit(1)
        }
      }
      catch (error) {
        logger.error('Failed to get latest version:', error)
        process.exit(1)
      }
    })

  cli
    .command('deps <package>', 'Show dependencies of a package')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--dev', 'Show dev dependencies')
    .option('--peer', 'Show peer dependencies')
    .option('--all', 'Show all dependency types')
    .example('buddy deps react')
    .example('buddy deps react --dev')
    .example('buddy deps react --all')
    .action(async (packageName: string, options: CLIOptions & { dev?: boolean, peer?: boolean, all?: boolean }) => {
      const { RegistryClient } = await import('../../src/registry/registry-client')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()

      try {
        const registryClient = new RegistryClient(process.cwd(), logger, undefined)
        const { lookUpPackage } = await import('../../src/registry/package-lookup')
        const found = await lookUpPackage(registryClient, packageName)

        if (!found) {
          logger.error(`Package "${packageName}" not found`)
          process.exit(1)
        }

        const { metadata, version } = found
        console.log(`📦 ${metadata.name}@${version} - Dependencies`)

        const showProd = !options.dev && !options.peer
        const showDev = options.dev || options.all
        const showPeer = options.peer || options.all

        if (showProd || options.all) {
          const deps = metadata.dependencies || {}
          const depCount = Object.keys(deps).length

          console.log(`\n📋 Production Dependencies (${depCount}):`)
          if (depCount > 0) {
            Object.entries(deps).forEach(([name, version]) => {
              console.log(`  ${name}: ${version}`)
            })
          }
          else {
            console.log('  No production dependencies')
          }
        }

        if (showDev) {
          const devDeps = metadata.devDependencies || {}
          const devDepCount = Object.keys(devDeps).length

          console.log(`\n🛠️  Dev Dependencies (${devDepCount}):`)
          if (devDepCount > 0) {
            Object.entries(devDeps).forEach(([name, version]) => {
              console.log(`  ${name}: ${version}`)
            })
          }
          else {
            console.log('  No dev dependencies')
          }
        }

        if (showPeer) {
          const peerDeps = metadata.peerDependencies || {}
          const peerDepCount = Object.keys(peerDeps).length

          console.log(`\n🤝 Peer Dependencies (${peerDepCount}):`)
          if (peerDepCount > 0) {
            Object.entries(peerDeps).forEach(([name, version]) => {
              console.log(`  ${name}: ${version}`)
            })
          }
          else {
            console.log('  No peer dependencies')
          }
        }
      }
      catch (error) {
        logger.error('Failed to get package dependencies:', error)
        process.exit(1)
      }
    })

  cli
    .command('compare <package> <version1> <version2>', 'Compare two versions of a package')
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy compare react 17.0.0 18.0.0')
    .example('buddy compare typescript 4.9.0 5.0.0')
    .action(async (packageName: string, version1: string, version2: string, options: CLIOptions) => {
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()

      try {
        console.log(`📊 Comparing ${packageName}: ${version1} vs ${version2}`)

        // Get package metadata to validate versions exist
        const { RegistryClient } = await import('../../src/registry/registry-client')
        const { compareVersions, lookUpPackage, parsePackageSpec, resolveVersion } = await import('../../src/registry/package-lookup')
        const registryClient = new RegistryClient(process.cwd(), logger, undefined)
        const found = await lookUpPackage(registryClient, parsePackageSpec(packageName).name)

        if (!found) {
          logger.error(`Package "${packageName}" not found`)
          process.exit(1)
        }

        const [from, to] = [version1, version2].map((wanted) => {
          const version = resolveVersion(found.metadata, wanted)
          if (version === null)
            console.log(`⚠️  Version ${wanted} not found in available versions`)
          return version ?? wanted
        }) as [string, string]
        const { direction, updateType, between } = compareVersions(from, to, found.versions)

        console.log(`\n🔍 Version Analysis:`)
        console.log(`   From: ${from}`)
        console.log(`   To:   ${to}`)
        if (direction === 'same') {
          console.log('   Both are the same version')
        }
        else {
          console.log(`   Type: ${updateType} ${direction === 'newer' ? 'update' : 'downgrade'}`)
          console.log(`   Gap:  ${between} stable versions between them`)
          console.log(`   ${direction === 'newer' ? '📈' : '📉'} ${to} is ${direction} than ${from}`)
        }

        console.log(`\n💡 Use 'buddy versions ${packageName}' to see all available versions`)
        console.log(`💡 Use 'buddy info ${packageName}' for detailed package information`)
      }
      catch (error) {
        logger.error('Failed to compare versions:', error)
        process.exit(1)
      }
    })

  cli
    .command('search <query>', 'Search for packages in the registry')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--limit <count>', 'Limit number of results', { default: '10' })
    .example('buddy search react')
    .example('buddy search "test framework" --limit 5')
    .action(async (query: string, options: CLIOptions & { limit?: string }) => {
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()

      try {
        const limit = Number.parseInt(options.limit || '10', 10)
        if (!Number.isSafeInteger(limit) || limit < 1) {
          logger.error('❌ Invalid --limit value. Must be a positive integer.')
          process.exit(1)
        }

        console.log(`🔍 Searching for: "${query}"`)
        console.log(`📊 Showing top ${limit} results\n`)

        const npmPath = Bun.which('npm')
        if (!npmPath) {
          // npm not available, use registry API search
          console.log('📡 Using npm registry API search...')
          const { RegistryClient } = await import('../../src/registry/registry-client')
          const registryClient = new RegistryClient(process.cwd(), logger, undefined)
          const results = await registryClient.searchPackages(query, limit)

          if (results.length === 0) {
            console.log(`❌ No packages found for "${query}"`)
            console.log('💡 Try different search terms or browse https://www.npmjs.com')
            return
          }

          results.forEach((pkg, index) => {
            console.log(`${index + 1}. 📦 ${pkg.name}@${pkg.version}`)
            if (pkg.description)
              console.log(`   📝 ${pkg.description}`)
            if (pkg.keywords && pkg.keywords.length > 0)
              console.log(`   🏷️  ${pkg.keywords.slice(0, 3).join(', ')}${pkg.keywords.length > 3 ? '...' : ''}`)
            console.log()
          })

          console.log(`✨ Use 'buddy info <package>' for detailed information`)
          return
        }

        // npm is available; pass `--` so queries starting with `-` cannot inject flags.
        const proc = Bun.spawn([npmPath, 'search', '--json', `--searchlimit=${limit}`, '--', query], {
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [output, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])

        if (stderr && options.verbose)
          logger.warn('npm search stderr:', stderr)

        if (code !== 0) {
          console.log('❌ Search failed')
          console.log(`💡 Try searching at https://www.npmjs.com/search?q=${encodeURIComponent(query)}`)
          process.exit(1)
        }

        const results = JSON.parse(output)
        const limitedResults = Array.isArray(results) ? results.slice(0, limit) : []

        if (limitedResults.length === 0) {
          console.log(`❌ No packages found for "${query}"`)
          console.log('💡 Try different search terms or browse https://www.npmjs.com')
          return
        }

        limitedResults.forEach((pkg: any, index: number) => {
          console.log(`${index + 1}. 📦 ${pkg.name}@${pkg.version}`)
          if (pkg.description)
            console.log(`   📝 ${pkg.description}`)
          if (pkg.keywords && pkg.keywords.length > 0)
            console.log(`   🏷️  ${pkg.keywords.slice(0, 3).join(', ')}${pkg.keywords.length > 3 ? '...' : ''}`)
          console.log()
        })

        console.log(`✨ Use 'buddy info <package>' for detailed information`)
      }
      catch (error) {
        logger.error('Failed to search packages:', error)
        console.log(`💡 Try searching at https://www.npmjs.com/search?q=${encodeURIComponent(query)}`)
        process.exit(1)
      }
    })
}
