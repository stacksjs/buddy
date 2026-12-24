/** How often the generated pipeline runs. */
export interface PipelineSchedule {
  /** Cron for dependency updates */
  update: string
  /** Cron for the dashboard refresh */
  dashboard: string
}

/** Defaults matching the GitHub Actions "standard" preset. */
export const DEFAULT_SCHEDULE: PipelineSchedule = {
  update: '0 */2 * * *',
  dashboard: '0 9 * * 1,3,5',
}

/**
 * Buddy compares against the base branch with git and regenerates lock files
 * with the project's own package manager. The Bun image has neither git nor npm.
 */
const IMAGE = 'node:24'

const IMAGE_NOTE = [
  '# Has git, npm and yarn. Lock files are regenerated with the tool that made',
  '# them, so a Composer or pantry project needs an image that has those too.',
]

const TOOLING = ['npm install --global bun', 'corepack enable pnpm']

/**
 * Generate a `.gitlab-ci.yml` fragment that runs Buddy.
 *
 * GitLab has no equivalent of a workflow's `schedule:` block — pipeline
 * schedules are configured in the project UI and surface to the job as
 * `$CI_PIPELINE_SOURCE == "schedule"` plus a variable the schedule sets. The
 * generated file therefore branches on a `BUDDY_JOB` variable, and the
 * instructions say which schedules to create. Pretending otherwise would
 * produce a file that never runs and gives no clue why.
 *
 * @param options - Whether to include the review job
 * @returns YAML to write to `.gitlab-ci.yml`
 * @example
 * ```ts
 * await Bun.write('.gitlab-ci.yml', generateGitLabPipeline({ review: true }))
 * ```
 */
export function generateGitLabPipeline(options: { review?: boolean } = {}): string {
  const lines = [
    '# Buddy — dependency updates for GitLab',
    '#',
    '# GitLab schedules live in the project UI, not in this file:',
    '#   Settings → CI/CD → Pipeline schedules → New schedule',
    '#',
    '# Create two schedules, each with a variable:',
    `#   BUDDY_JOB=update      cron: ${DEFAULT_SCHEDULE.update}`,
    `#   BUDDY_JOB=dashboard   cron: ${DEFAULT_SCHEDULE.dashboard}`,
    '#',
    '# Set GITLAB_TOKEN as a masked CI/CD variable with `api` scope. The',
    '# ambient CI_JOB_TOKEN cannot open merge requests.',
  ]

  if (options.review) {
    lines.push(
      '#',
      '# For full AI code reviews, also set a masked provider key such as',
      '# ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY, or OPENROUTER_API_KEY.',
      '# Without one, buddy:review automatically falls back to --light mode.',
    )
  }

  lines.push(
    '',
    '.buddy:',
    ...IMAGE_NOTE.map(line => `  ${line}`),
    `  image: ${IMAGE}`,
    '  before_script:',
    ...TOOLING.map(command => `    - ${command}`),
    '',
    'buddy:update:',
    '  extends: .buddy',
    '  rules:',
    '    - if: $CI_PIPELINE_SOURCE == "schedule" && $BUDDY_JOB == "update"',
    '    - if: $CI_PIPELINE_SOURCE == "web" && $BUDDY_JOB == "update"',
    '  script:',
    '    - bunx @buddysh/buddy update --verbose',
    '',
    'buddy:dashboard:',
    '  extends: .buddy',
    '  rules:',
    '    - if: $CI_PIPELINE_SOURCE == "schedule" && $BUDDY_JOB == "dashboard"',
    '    - if: $CI_PIPELINE_SOURCE == "web" && $BUDDY_JOB == "dashboard"',
    '  script:',
    '    - bunx @buddysh/buddy dashboard',
    '',
    'buddy:check:',
    '  extends: .buddy',
    '  rules:',
    '    # Runs on merge request events so a ticked rebase box is picked up',
    '    # without waiting for the next schedule.',
    '    - if: $CI_PIPELINE_SOURCE == "merge_request_event"',
    '  script:',
    '    - bunx @buddysh/buddy update-check --verbose',
  )

  if (options.review) {
    lines.push(
      '',
      'buddy:review:',
      '  extends: .buddy',
      '  rules:',
      '    - if: $CI_PIPELINE_SOURCE == "merge_request_event"',
      '  script:',
      '    - |',
      '      if [ -n "$CI_MERGE_REQUEST_IID" ]; then',
      '        if [ -n "$ANTHROPIC_API_KEY$OPENAI_API_KEY$GOOGLE_API_KEY$GEMINI_API_KEY$OPENROUTER_API_KEY" ]; then',
      '          bunx @buddysh/buddy review "$CI_MERGE_REQUEST_IID" --auto --verbose',
      '        else',
      '          bunx @buddysh/buddy review "$CI_MERGE_REQUEST_IID" --auto --light --verbose',
      '        fi',
      '      fi',
    )
  }

  return `${lines.join('\n')}\n`
}

/**
 * Generate a `bitbucket-pipelines.yml` that runs Buddy.
 *
 * Bitbucket's scheduled pipelines are configured in the UI and point at one of
 * the `custom:` pipelines below, so the header instructions explain how to wire
 * them up rather than leaving a file that silently never fires.
 *
 * @param options - Whether to include the review pipeline
 * @returns YAML to write to `bitbucket-pipelines.yml`
 */
export function generateBitbucketPipeline(options: { review?: boolean } = {}): string {
  const bitbucketTooling = TOOLING.map(command => `            - ${command}`)
  const lines = [
    '# Buddy — dependency updates for Bitbucket Cloud',
    '#',
    '# Bitbucket schedules live in the UI, not in this file:',
    '#   Repository settings → Pipelines → Schedules',
    '#',
    '# Point a schedule at the buddy-update pipeline below.',
    '#',
    '# Set BITBUCKET_TOKEN as a secured repository variable. It needs',
    '# pull-request write and repository write.',
    '#',
    '# There is no dependency dashboard: it is an issue, and Bitbucket Cloud',
    '# removed its issue tracker in August 2026.',
  ]

  if (options.review) {
    lines.push(
      '#',
      '# For full AI code reviews, also set a secured provider key such as',
      '# ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY, or OPENROUTER_API_KEY.',
      '# Without one, Buddy review automatically falls back to --light mode.',
    )
  }

  lines.push(
    '',
    ...IMAGE_NOTE,
    `image: ${IMAGE}`,
    '',
    'pipelines:',
    '  custom:',
    '    buddy-update:',
    '      - step:',
    '          name: Dependency updates',
    '          script:',
    ...bitbucketTooling,
    '            - bunx @buddysh/buddy update --verbose',
    '',
    '  pull-requests:',
    '    \'**\':',
    '      - step:',
    '          name: Buddy check',
    '          script:',
    ...bitbucketTooling,
    '            - bunx @buddysh/buddy update-check --verbose',
  )

  if (options.review) {
    lines.push(
      '      - step:',
      '          name: Buddy review',
      '          script:',
      ...bitbucketTooling,
      '            - |',
      '              if [ -n "$BITBUCKET_PR_ID" ]; then',
      '                if [ -n "$ANTHROPIC_API_KEY$OPENAI_API_KEY$GOOGLE_API_KEY$GEMINI_API_KEY$OPENROUTER_API_KEY" ]; then',
      '                  bunx @buddysh/buddy review "$BITBUCKET_PR_ID" --auto --verbose',
      '                else',
      '                  bunx @buddysh/buddy review "$BITBUCKET_PR_ID" --auto --light --verbose',
      '                fi',
      '              fi',
    )
  }

  return `${lines.join('\n')}\n`
}

/**
 * Pick the CI template for a provider.
 *
 * @param provider - Provider name
 * @param options - Whether to include the review job
 * @returns The file path to write and its content, or null for GitHub, whose
 * workflows are generated by the richer path in `src/setup.ts`
 */
export function ciTemplateFor(
  provider: string,
  options: { review?: boolean } = {},
): { path: string, content: string } | null {
  switch (provider) {
    case 'gitlab':
      return { path: '.gitlab-ci.yml', content: generateGitLabPipeline(options) }
    case 'bitbucket':
      return { path: 'bitbucket-pipelines.yml', content: generateBitbucketPipeline(options) }
    default:
      return null
  }
}
