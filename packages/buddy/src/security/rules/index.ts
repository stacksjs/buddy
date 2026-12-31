import type { Rule } from '../types'
import { bashInjection } from './bash-injection'
import { dangerousPullRequestTarget } from './dangerous-pull-request-target'
import { excessivePermissions } from './excessive-permissions'
import { inheritedSecrets } from './inherited-secrets'
import { missingTimeout } from './missing-timeout'
import { selfHostedExposure } from './self-hosted-exposure'
import { unpinnedAction } from './unpinned-action'

export const rules: Rule[] = [
  unpinnedAction,
  excessivePermissions,
  dangerousPullRequestTarget,
  bashInjection,
  inheritedSecrets,
  missingTimeout,
  selfHostedExposure,
]

export {
  bashInjection,
  dangerousPullRequestTarget,
  excessivePermissions,
  inheritedSecrets,
  missingTimeout,
  selfHostedExposure,
  unpinnedAction,
}
