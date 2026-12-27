import type { ProviderCommand } from '@harness/drivers'
import { describe, expect, it } from 'bun:test'
import { createFileMentionPicker, harnessCommands, matchingCommands } from '../src/browser-file-mentions'

const agent: ProviderCommand[] = [
  { prefix: '/', name: 'release', description: 'Publish a build' },
  { prefix: '/', name: 'review', description: 'Check the current changes', argumentHint: '<branch>' },
  { prefix: '$', name: 'review-notes', description: 'Summarize a review' },
]

function composer(commands: () => Promise<ProviderCommand[]> = async () => agent) {
  const box = {
    value: '', selectionStart: 0, selectionEnd: 0, readOnly: false, form: null,
    setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end },
    setRangeText(text: string, start: number, end: number) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end)
      this.selectionStart = this.selectionEnd = start + text.length
    },
    focus() {},
  }
  const seen: { menu: { items: { label: string, kind: string }[], status: string } | null } = { menu: null }
  const picker = createFileMentionPicker({
    editor: () => box as unknown as HTMLTextAreaElement, popup: () => null, commands,
    updateMenu: (menu) => { seen.menu = menu }, inserted: () => {},
  })
  const press = (key: string) => picker.keydown({ key, preventDefault() {} } as KeyboardEvent)
  return { box, seen, press, async type(text: string) {
    box.value = text
    box.setSelectionRange(text.length, text.length)
    picker.update()
    await Bun.sleep(0)
  } }
}

describe('composer commands', () => {
  it('puts names that start with the query first', () => {
    expect(matchingCommands(agent, '/', 're').map(({ name }) => name)).toEqual(['release', 'review'])
    expect(matchingCommands(agent, '/', 'changes').map(({ name }) => name)).toEqual(['review'])
    expect(matchingCommands(agent, '$', '').map(({ name }) => name)).toEqual(['review-notes'])
  })

  it('offers compaction only where the agent can do it', () => {
    expect(harnessCommands('codex').map(({ name }) => name)).toEqual(['clear', 'compact'])
    expect(harnessCommands('cursor').map(({ name }) => name)).toEqual(['clear'])
  })

  it('opens at the start of a message and leaves paths and prices alone', async () => {
    const { seen, type } = composer()
    await type('/')
    expect(seen.menu?.items.map(({ label }) => label)).toEqual(['/release', '/review <branch>'])
    for (const text of ['Compare /re', '/usr/re', 'Costs $5', '/nothing-like-this']) {
      await type(text)
      expect(seen.menu).toBeNull()
    }
    await type('Use $rev')
    expect(seen.menu?.items).toMatchObject([{ label: '$review-notes', kind: 'skill' }])
  })

  it('fills in a partial name and sends a complete one', async () => {
    const { box, press, type } = composer()
    await type('/rev')
    expect(press('Enter')).toBe(true)
    expect(box.value).toBe('/review ')
    await type('/review')
    expect(press('Enter')).toBe(false)
    expect(box.value).toBe('/review')
  })

  it('says when the list could not be read', async () => {
    const { seen, type } = composer(async () => { throw new Error('offline') })
    await type('/')
    expect(seen.menu?.status).toBe('error')
  })
})
