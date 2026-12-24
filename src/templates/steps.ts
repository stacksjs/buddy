/**
 * Workflow steps shared by every generated GitHub Actions job that writes
 * dependency updates.
 *
 * Each is conditional on the file that makes the tool necessary, evaluated on
 * the runner rather than here, so a project that adds a lock file later does
 * not have to regenerate its workflows.
 */

/** Steps that make `composer` available, so `composer.lock` can be regenerated. */
export function composerSetupSteps(): string {
  return `
      - name: Setup PHP and Composer (if needed)
        if: \${{ hashFiles('**/composer.json') != '' }}
        uses: shivammathur/setup-php@v2
        with:
          php-version: '8.4'
          tools: composer
          coverage: none

      - name: Install Composer dependencies (if needed)
        if: \${{ hashFiles('composer.json') != '' }}
        run: composer install --prefer-dist --optimize-autoloader
`
}

/**
 * Step that makes `pantry` available, so `pantry.lock` can be regenerated.
 *
 * Only the tool is installed: Buddy resolves the lock file itself, and the
 * project's own dependencies are installed by the step after this one.
 */
export function pantrySetupStep(): string {
  return `
      - name: Setup Pantry (if needed)
        if: \${{ hashFiles('**/pantry.lock') != '' }}
        uses: pantry-pm/pantry/packages/action@v0.11.26
        with:
          install: 'false'
`
}

/**
 * Step that makes `pnpm` and `yarn` available, so their lock files can be
 * regenerated with the version `packageManager` names.
 *
 * Corepack is installed rather than expected: Node stopped shipping it.
 */
export function corepackSetupStep(): string {
  return `
      - name: Setup pnpm and Yarn (if needed)
        if: \${{ hashFiles('**/pnpm-lock.yaml', '**/yarn.lock') != '' }}
        run: npm install --global --force corepack && corepack enable
`
}

/** Steps that install Bun, which Buddy runs on, and the project's own dependencies. */
export function bunSetupSteps(): string {
  return `
      - name: Setup Bun
        uses: oven-sh/setup-bun@v2
${bunInstallStep()}`
}

/** Step that installs the project's dependencies, which a config file may import. */
export function bunInstallStep(): string {
  return `
      - name: Install dependencies
        if: \${{ hashFiles('package.json') != '' }}
        run: bun install
`
}

/** Steps for a job that writes updates, which has to run every package manager. */
export function updateSetupSteps(): string {
  return `
      - name: Setup Bun
        uses: oven-sh/setup-bun@v2
${corepackSetupStep()}${composerSetupSteps()}${pantrySetupStep()}${bunInstallStep()}`
}
