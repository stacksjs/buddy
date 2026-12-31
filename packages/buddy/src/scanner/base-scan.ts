import type { RunContext } from '../run-context'
import type { UpdateScanResult, UpdateSelection } from '../types'
import { createRunContext, onBaseBranch } from '../run-context'
import { scanForUpdates } from './scan'

/**
 * Scan the base branch rather than whatever is checked out.
 *
 * A pull request changes the base branch, so what is outdated there is what
 * matters: a checkout may be on a feature branch, mid-edit, or weeks behind.
 *
 * @param context - The run
 * @param selection - Part of the updates to look at; everything by default
 * @returns Updates available for the base branch
 */
export async function scanBaseBranch(context: RunContext, selection?: UpdateSelection): Promise<UpdateScanResult> {
  return await onBaseBranch(context, snapshot =>
    scanForUpdates(snapshot.isolated ? createRunContext(context.config, snapshot.path) : context, selection))
}
