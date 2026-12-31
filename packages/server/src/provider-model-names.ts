import type { DriverKind } from '@harness/contract'
import type { ProviderModel } from '@harness/drivers'
import type { WorkspaceState } from '@harness/engine'
import type { SavedProviderLaunch } from './provider-instances'

type CatalogWorkspace = Pick<WorkspaceState, 'id' | 'profileId' | 'path'>
const retainedCatalogs = 128

function catalogKey(workspace: CatalogWorkspace, kind: DriverKind, account: number | undefined, launch: SavedProviderLaunch): string {
  return JSON.stringify([
    workspace.id, workspace.profileId, workspace.path, kind, account,
    launch.binaryPath, launch.home, launch.codexSharedHome, launch.chatGptClientId, launch.kiroCredentialId,
  ])
}

/** Published picker catalogs only. Looking up a label never launches a provider probe. */
export class ProviderModelNames {
  private readonly catalogs = new Map<string, ReadonlyMap<string, string>>()

  remember(workspace: CatalogWorkspace, kind: DriverKind, account: number | undefined, launch: SavedProviderLaunch, models?: readonly ProviderModel[]): void {
    const key = catalogKey(workspace, kind, account, launch)
    this.catalogs.delete(key)
    if (!models?.length) return

    const names = new Map<string, string>()
    for (const model of models) {
      const name = typeof model.name === 'string' ? model.name.trim().slice(0, 200) : ''
      if (name && !names.has(model.id)) names.set(model.id, name)
    }
    if (!names.size) return
    this.catalogs.set(key, names)
    if (this.catalogs.size > retainedCatalogs) {
      const oldest = this.catalogs.keys().next().value
      if (oldest !== undefined) this.catalogs.delete(oldest)
    }
  }

  name(workspace: CatalogWorkspace, kind: DriverKind, account: number | undefined, launch: SavedProviderLaunch | null, model: string | undefined): string | undefined {
    if (!model || !launch) return
    return this.catalogs.get(catalogKey(workspace, kind, account, launch))?.get(model)
  }
}
