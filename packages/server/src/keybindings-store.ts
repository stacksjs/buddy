/**
 * Stored keyboard overrides.
 *
 * Shortcuts belong to the browser's origin. A change on loopback does not
 * reach a paired remote origin.
 *
 * Only overrides are written. Storing the full table would freeze today's
 * defaults into every browser, so a later change to a default chord would
 * reach nobody who had ever opened this pane. An empty override stores a
 * deliberate unassignment.
 */

import { chordText, conflictingCommand, defaultKeybindings, parseChord, resolveKeybindings } from './keybindings'
import type { KeybindingCommand, KeybindingPlatform, Keybindings, ResolvedKeybindings } from './keybindings'

export const KEYBINDINGS_KEY = 'harness.keybindings.v1'

/** The slice of `Storage` this needs, so a test can pass a plain object. */
export interface KeybindingStorage {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

export type SaveResult =
  | { ok: true, resolved: ResolvedKeybindings }
  | { ok: false, reason: 'invalid' }
  | { ok: false, reason: 'conflict', command: KeybindingCommand }

export interface KeybindingStore {
  read: () => ResolvedKeybindings
  save: (id: string, chord: string) => SaveResult
  unassign: (id: string) => ResolvedKeybindings
  reset: (id: string) => SaveResult
  resetAll: () => ResolvedKeybindings
}

/**
 * Open the override store.
 *
 * Every read goes back to storage rather than to a cached copy: another tab on
 * the same origin may have rebound a chord, and a stale table would answer a
 * keypress with the wrong command.
 */
export function createKeybindingStore(storage: KeybindingStorage, key = KEYBINDINGS_KEY, platform: KeybindingPlatform = {}): KeybindingStore {
  let sessionOverrides: Keybindings | undefined

  function read(): ResolvedKeybindings {
    if (sessionOverrides) return resolveKeybindings(sessionOverrides, platform)
    let stored: unknown = null
    try {
      const raw = storage.getItem(key)
      // A quota-blocked or disabled store, and a store holding something that
      // is not JSON, both resolve to the defaults rather than throwing: the
      // keyboard is not the place to take the page down.
      stored = raw ? JSON.parse(raw) : null
    }
    catch {
      stored = null
    }
    return resolveKeybindings(stored, platform)
  }

  function write(overrides: Keybindings): ResolvedKeybindings {
    try {
      if (Object.keys(overrides).length) storage.setItem(key, JSON.stringify(overrides))
      else storage.removeItem(key)
      sessionOverrides = undefined
    }
    catch {
      // Unwritable storage still rebinds for this page; it just will not
      // survive the reload.
      sessionOverrides = overrides
    }
    return read()
  }

  return {
    read,
    save(id, chord) {
      const parsed = parseChord(chord)
      if (!parsed) return { ok: false, reason: 'invalid' }
      const text = chordText(parsed)
      const current = read()
      if (!Object.hasOwn(current.bindings, id)) return { ok: false, reason: 'invalid' }
      const conflict = conflictingCommand(current.bindings, text, id)
      // Refused rather than reassigned. Taking a chord away from the other
      // command would leave it silently unbound, and the person rebinding
      // this one would not know.
      if (conflict) return { ok: false, reason: 'conflict', command: conflict }
      const overrides = { ...current.overrides }
      const resolved = resolveKeybindings({ ...overrides, [id]: text }, platform)
      // Back to default is an override removed, not an override recorded.
      if (resolved.overrides[id] === undefined) delete overrides[id]
      else overrides[id] = text
      return { ok: true, resolved: write(overrides) }
    },
    unassign(id) {
      const current = read()
      if (!Object.hasOwn(current.bindings, id) || !current.bindings[id]) return current
      return write({ ...current.overrides, [id]: '' })
    },
    reset(id) {
      const { bindings, overrides } = read()
      if (!Object.hasOwn(bindings, id)) return { ok: false, reason: 'invalid' }
      const chord = defaultKeybindings(platform)[id]
      const conflict = chord ? conflictingCommand(bindings, chord, id) : null
      if (conflict) return { ok: false, reason: 'conflict', command: conflict }
      delete overrides[id]
      return { ok: true, resolved: write(overrides) }
    },
    resetAll() {
      return write({})
    },
  }
}
