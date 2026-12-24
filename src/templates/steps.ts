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
