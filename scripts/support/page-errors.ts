/**
 * WebKit reports a request to the page's own host that a navigation cut off as refused by
 * access control, even when the page handles the failure. Nothing there can refuse one.
 */
export function cutOffByNavigation(error: string): boolean {
  return /^\/?(?:http:\/)?\/?(?:localhost|127\.0\.0\.1):\d+\/\S* due to access control checks\.$/u.test(error)
}
