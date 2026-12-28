import type { CompanionThread } from '@harness/contract'
import type { NativeCraft } from '@stacksjs/stx/native'
import { chooseHost, noticesOn, openHost, readThreads, savedHosts, threadNotices } from './harness-client'

const seenName = (hostId: string, profileId: number) => `harness-seen-${hostId}-${profileId}`

/**
 * Runs beside the screens for the app's whole life. The system wakes it now
 * and then in the background to ask each computer for news.
 */
export default function app(craft: NativeCraft): () => void {
  async function check(tell: boolean): Promise<boolean> {
    let reached = true
    for (const entry of savedHosts().hosts) {
      try {
        const { profileId } = await openHost(entry)
        if (profileId === null) continue
        const threads = await readThreads(entry, profileId)
        const seen = craft.snapshots.get<CompanionThread[]>(seenName(entry.id, profileId))
        await craft.snapshots.set(seenName(entry.id, profileId), threads)
        if (!tell || !seen) continue
        for (const { thread, body } of threadNotices(seen, threads).slice(0, 5))
          await craft.notifications.schedule({ title: thread.title, body, delay: 1000, data: { path: `/threads/${thread.id}`, host: entry.id } })
      }
      catch { reached = false }
    }
    return reached
  }

  const refresh = (event: Event) => {
    const { id } = (event as CustomEvent<{ id?: string }>).detail ?? {}
    const done = noticesOn() ? check(true) : Promise.resolve(true)
    void done.catch(() => false).then(ok => craft.background?.complete(ok, id))
  }
  const tapped = async (event: Event) => {
    const detail = (event as CustomEvent<{ path?: string, host?: string, data?: { path?: string, host?: string } }>).detail
    const path = detail?.data?.path ?? detail?.path
    const hostId = detail?.data?.host ?? detail?.host
    if (typeof path !== 'string' || !/^\/threads\/\d+$/u.test(path)) return
    // The thread belongs to the computer the news came from.
    if (hostId && savedHosts().hosts.some(entry => entry.id === hostId) && savedHosts().active !== hostId)
      await chooseHost(hostId)
    craft.navigation.open(path)
  }
  // Leaving the app marks what was seen, so the next check tells only what is new.
  const stop = craft.lifecycle.onStateChange((state) => { if (state === 'background' && noticesOn()) void check(false) })
  addEventListener('craftBackgroundRefresh', refresh)
  addEventListener('craftNotificationResponse', tapped)
  return () => {
    stop()
    removeEventListener('craftBackgroundRefresh', refresh)
    removeEventListener('craftNotificationResponse', tapped)
  }
}
