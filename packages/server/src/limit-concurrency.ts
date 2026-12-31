/** Run at most `limit` of these at once. The rest wait their turn, in order. */
export function limitConcurrency(limit: number): <T>(work: () => Promise<T>) => Promise<T> {
  const waiting: Array<() => void> = []
  let active = 0
  return async (work) => {
    if (active < limit) active++
    // The one that ends hands over its place, so the count stays as it is.
    else await new Promise<void>(resolve => waiting.push(resolve))
    try { return await work() }
    finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}
