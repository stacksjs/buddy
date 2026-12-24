# Dependency Scanning

Buddy's dependency scanning engine is built on top of Bun's native dependency management tools and provides intelligent, fast, and accurate dependency analysis across multiple dependency file formats.

## How It Works

Buddy uses multiple scanning approaches depending on the file type:

### Package.json Scanning

- **Native Performance**: Direct integration with Bun's C++ engine using `bun outdated`
- **Accurate Detection**: Uses lockfile analysis for precise version matching
- **Multi-Registry Support**: npm, JSR, and other registries
- **Package Manager Agnostic**: Works with npm, yarn, pnpm, and Bun

### Dependency File Scanning

- **pkgx Integration**: Uses `ts-pantry` library for parsing dependency files
- **Registry Compatibility**: Full compatibility with pkgx registry ecosystem
- **Format Support**: Handles multiple YAML formats (`.yaml`, `.yml`)
- **Launchpad Support**: Compatible with Launchpad dependency files

## Supported File Types

Buddy automatically detects and scans these dependency file formats:

```bash
# Traditional package files
package.json                 # npm dependencies

# Launchpad/pkgx dependency files
deps.yaml                    # Main dependency format
deps.yml                     # Alternative extension
dependencies.yaml            # Alternative naming
dependencies.yml             # Alternative naming + extension
pkgx.yaml                    # pkgx-specific format
pkgx.yml                     # pkgx-specific + alternative extension
.deps.yaml                   # Hidden configuration files
.deps.yml                    # Hidden + alternative extension

# Container images
Dockerfile, *.dockerfile     # FROM, COPY --from, # syntax=, and ARG defaults
Containerfile
compose.yml                  # Services that pull an image
.github/workflows/*.yml      # container:, services: and docker:// steps

# Actions
.github/workflows/*.yml      # uses:
action.yml                   # Your own composite actions
```

An `ARG` that builds the tags of two different images is left alone, because
they could not move apart. Versions in `.nvmrc`, `.tool-versions`,
`packageManager` and `npm:` aliases are not updated; the
[dashboard](/features/dependency-dashboard) lists them.

All dependency files are scanned using the same intelligent update strategies and can be configured independently.

## Scanning Strategies

### Update Strategies

Configure how aggressively Buddy should scan for updates:

```typescript
// buddy.config.ts
export default {
  packages: {
    strategy: 'patch', // 'major' | 'minor' | 'patch' | 'all'
  }
}
```

#### Strategy Types

- **`all`** (default): Scan for all available updates
- **`major`**: Only major version updates (1.x.x → 2.x.x)
- **`minor`**: Minor and patch updates (1.1.x → 1.2.x)
- **`patch`**: Only patch updates (1.1.1 → 1.1.2)

### Package Filtering

#### Ignore Packages

Skip specific packages from scanning. Entries are compared by exact name — no
globs:

```typescript
export default {
  packages: {
    ignore: [
      '@types/node', // Exact package name
      'react', // Dependencies you want to control manually
    ]
  }
}
```

To skip a whole family, use a rule with `matchPackages`, which does take
patterns:

```typescript
export default {
  packages: {
    rules: [
      { matchPackages: ['@types/*'], enabled: false }
    ]
  }
}
```

#### Pin Specific Versions

Lock packages to specific versions:

```typescript
export default {
  packages: {
    pin: {
      typescript: '^5.0.0', // Pin to major version
      react: '18.2.0', // Pin to exact version
    }
  }
}
```

## Package Groups

Organize related packages together for coordinated updates:

```typescript
export default {
  packages: {
    groups: [
      {
        name: 'React Ecosystem',
        patterns: ['react', 'react-dom', '@types/react'],
        strategy: 'minor'
      },
      {
        name: 'Build Tools',
        patterns: ['typescript', 'vite', 'rollup'],
        strategy: 'patch'
      }
    ]
  }
}
```

## CLI Commands

### Basic Scanning

```bash
# Scan all dependencies
buddy scan

# Verbose output with detailed information
buddy scan --verbose

# Scan with specific strategy
buddy scan --strategy patch
```

### Targeted Scanning

```bash
# Scan specific packages only
buddy scan --packages "react,typescript"

# Use glob patterns
buddy scan --pattern "@types/*"

# Ignore specific packages during scan
buddy scan --ignore "eslint,prettier"
```

### Check Specific Packages

```bash
# Check if specific packages have updates
buddy check react typescript

# Check with specific strategy
buddy check react --strategy minor
```

## Scan Results

Buddy provides detailed scan results with:

### Package Information

- Current version
- Latest available version
- Update type (major/minor/patch)
- Package metadata (description, homepage, license)

### Update Analysis

- **Security Updates**: Automatically detected security-related packages
- **Breaking Changes**: Major version updates flagged for review
- **Release Notes**: Automatically fetched from package registries

### Example Output

```bash
✓ Found 3 package updates

📦 React Ecosystem (2 updates)
  react: ^18.2.0 → ^18.3.1 (minor)
  @types/react: ^18.2.45 → ^18.3.1 (minor)

📦 Development Tools (1 update)
  typescript: ^5.3.3 → ^5.4.2 (minor)

🔒 Security: 0 packages
⚠️  Breaking: 0 packages
📈 Total: 3 packages ready for update
```

## Advanced Features

### Registry Integration

Buddy integrates with npm registry APIs to provide:

- Package existence validation
- Version history and changelog links
- Download statistics and popularity metrics
- Security vulnerability information

### Intelligent Filtering

- **Dependency Type Detection**: Separates prod, dev, peer, and optional dependencies
- **Monorepo Awareness**: Handles workspace dependencies correctly
- **Lock File Analysis**: Uses package-lock.json/bun.lockb for accurate versions

### Performance Optimization

- **Parallel Processing**: Scans multiple packages concurrently
- **Caching**: Intelligent caching of registry responses
- **Incremental Updates**: Only re-scans changed dependencies

## Configuration Examples

### Conservative Project

```typescript
export default {
  packages: {
    strategy: 'patch',
    ignore: ['react', 'vue', 'angular'], // Keep major frameworks stable
    groups: [
      {
        name: 'Security Updates',
        patterns: ['helmet', 'cors', 'express-rate-limit'],
        strategy: 'all' // Always get security updates
      }
    ]
  }
}
```

### Aggressive Updates

```typescript
export default {
  packages: {
    strategy: 'all',
    ignore: ['@types/node'], // Only ignore Node.js types
    groups: [
      {
        name: 'Frontend',
        patterns: ['react*', 'vue*', '@vue/*'],
        strategy: 'minor' // Allow minor updates for frontend
      }
    ]
  }
}
```

## Best Practices

1. **Start Conservative**: Begin with `patch` strategy and gradually increase
2. **Group Related Packages**: Keep ecosystems together (React, Vue, etc.)
3. **Review Major Updates**: Always review breaking changes manually
4. **Use Ignore Lists**: Skip packages you manage manually
5. **Monitor Security**: Enable all updates for security-related packages

## Troubleshooting

### Common Issues

**Scan finds no updates:**

- Check if packages are in ignore list
- Verify strategy allows the available update types
- Ensure package.json is readable

**Some dependencies could not be checked:**

A scan names the dependencies whose registry gave no answer instead of calling them up to date. Usually the runner has no access to a private registry: check its credentials in `.npmrc` or `bunfig.toml`. When no registry answers at all, the scan fails.

**Incorrect versions detected:**

- Update Bun to latest version
- Clear Bun cache: `bun install --force`
- Check for corrupted lockfiles

**Performance issues:**

- Reduce concurrent scans in large monorepos
- Use more specific package patterns
- Enable caching in CI environments

## File ownership

Discovery scans regular manifest files in real project directories. Symbolic links, including package-manager aliases into installed dependencies, are excluded. Real workspace and vendored manifests remain discoverable. Git update-target and write-boundary checks still apply before a dependency change is committed.
