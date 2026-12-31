import { expect, it } from 'bun:test'
import { keepAwake } from '../src/keep-awake'

it('keeps one inhibitor between turns and releases it after the final grace period', async () => {
  const exits: Array<ReturnType<typeof Promise.withResolvers<number>>> = []
  let releases = 0
  const update = keepAwake(() => {
    const child = Promise.withResolvers<number>()
    exits.push(child)
    return { exited: child.promise, release: () => { releases++; child.resolve(0) } }
  }, 15)

  update(true, false)
  expect(exits).toHaveLength(0)
  update(true, true)
  update(true, false)
  update(true, true)
  await Bun.sleep(35)
  expect(exits).toHaveLength(1)
  expect(releases).toBe(0)
  update(true, false)
  await Bun.sleep(35)
  expect(releases).toBe(1)
  update(true, true)
  expect(exits).toHaveLength(2)
  update(false, true)
  expect(releases).toBe(2)
})
