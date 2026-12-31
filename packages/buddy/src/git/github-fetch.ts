/** Where Git gets a pull request from GitHub, signed in the way `gh` is. */
export interface PullRequestSource {
  url: string
  ref: string
  /** Git options that belong to this address alone */
  options: string[]
}

export function githubPullRequestSource(repository: string, number: number): PullRequestSource {
  return {
    url: `https://github.com/${repository}.git`,
    ref: `refs/pull/${number}/head`,
    options: [
      '-c', 'credential.https://github.com.helper=',
      '-c', 'credential.https://github.com.helper=!gh auth git-credential',
    ],
  }
}
