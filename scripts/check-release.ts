/* eslint-disable no-console */
import process from 'node:process'
import { version } from '../package.json'

/**
 * Refuse to release what is not the tagged version, or never was on `main`.
 *
 * @param env - Environment of the workflow run
 * @param isOnMain - Whether the commit is part of `main`
 * @returns Why this must not be published, or nothing
 */
export function releaseMistake(env: Record<string, string | undefined>, isOnMain: boolean): string | undefined {
  if (env.GITHUB_REF_TYPE !== 'tag')
    return `${env.GITHUB_REF_NAME} is not a tag. Run this workflow on the tag of a release.`
  if (env.GITHUB_REF_NAME !== `v${version}`)
    return `The tag is ${env.GITHUB_REF_NAME}, but package.json says ${version}.`
  if (!isOnMain)
    return `${env.GITHUB_REF_NAME} is not on main, so nothing on it was reviewed or checked there.`
}

if (import.meta.main) {
  const { exitCode } = Bun.spawnSync(['git', 'merge-base', '--is-ancestor', 'HEAD', 'origin/main'], { stderr: 'inherit' })
  const mistake = releaseMistake(process.env, exitCode === 0)
  if (mistake) {
    console.error(`::error::${mistake}`)
    process.exit(1)
  }
  console.log(`Releasing v${version}`)
}
