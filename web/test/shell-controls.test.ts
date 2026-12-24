import assert from 'node:assert/strict'
import test from 'node:test'
import { matchGlobalShortcut, matchLayoutShortcut, shortcutLabels } from '../src/dd-events.ts'
import {
  DEFAULT_SIDEBAR_TAB,
  loadSidebarTab,
  parseSidebarTab,
  saveSidebarTab,
  SIDEBAR_TAB_STORAGE_KEY,
  SIDEBAR_TABS,
} from '../src/shell-controls.ts'

test('shortcutLabels exposes complete cross-platform spatial keymap labels', () => {
  const mac = shortcutLabels(true)
  assert.equal(mac.spotlight, '⌘K')
  assert.equal(mac.studioToggle, '⌥S')
  assert.equal(mac.sidebarToggle, '⌘\\')
  assert.equal(mac.audioToggle, 'A')
  assert.equal(mac.danmakuToggle, 'D')
  assert.equal(mac.composer, '/')
  assert.equal(mac.sources, 'L')
  assert.equal(mac.help, '?')
  assert.equal(mac.layoutAuto, '0')

  const win = shortcutLabels(false)
  assert.equal(win.spotlight, 'Ctrl+K')
  assert.equal(win.studioToggle, 'Alt+S')
  assert.equal(win.sidebarToggle, 'Ctrl+\\')
})

test('matchGlobalShortcut handles new spatial shortcuts and respects editable/modal guards', () => {
  const base = { apple: true, inEditable: false, modalOpen: false, studioActive: false }

  assert.equal(matchGlobalShortcut({ key: 'a' }, base), 'audio-toggle')
  assert.equal(matchGlobalShortcut({ key: 'D' }, base), 'danmaku-toggle')
  assert.equal(matchGlobalShortcut({ key: 'l' }, base), 'sources-open')
  assert.equal(matchGlobalShortcut({ key: '?' }, base), 'help-open')
  assert.equal(matchGlobalShortcut({ key: '\\', metaKey: true }, base), 'sidebar-toggle')
  assert.equal(matchGlobalShortcut({ key: '\\', ctrlKey: true }, { ...base, apple: false }), 'sidebar-toggle')
  assert.equal(matchGlobalShortcut({ key: 'Backslash', code: 'Backslash', metaKey: true }, base), 'sidebar-toggle')

  // Editable controls exempt single keys, but allow Cmd+K / Cmd+\ / Escape
  assert.equal(matchGlobalShortcut({ key: 'a' }, { ...base, inEditable: true }), null)
  assert.equal(matchGlobalShortcut({ key: 'd' }, { ...base, inEditable: true }), null)
  assert.equal(matchGlobalShortcut({ key: 'l' }, { ...base, inEditable: true }), null)
  assert.equal(matchGlobalShortcut({ key: '?' }, { ...base, inEditable: true }), null)
  assert.equal(matchGlobalShortcut({ key: '\\', metaKey: true }, { ...base, inEditable: true }), 'sidebar-toggle')

  // Open modals block single-key shortcuts and sidebar toggle
  assert.equal(matchGlobalShortcut({ key: 'a' }, { ...base, modalOpen: true }), null)
  assert.equal(matchGlobalShortcut({ key: 'l' }, { ...base, modalOpen: true }), null)
  assert.equal(matchGlobalShortcut({ key: '\\', metaKey: true }, { ...base, modalOpen: true }), null)

  // Never hijack Cmd+M / Ctrl+M
  assert.equal(matchGlobalShortcut({ key: 'm', metaKey: true }, base), null)
  assert.equal(matchGlobalShortcut({ key: 'm', ctrlKey: true }, { ...base, apple: false }), null)
})

test('matchLayoutShortcut maps digits 0 and 1-5 to Auto / 1 / 4 / 8 / 16 / 32 in Wall Mode only', () => {
  const wall = { inEditable: false, modalOpen: false, studioActive: false }
  assert.equal(matchLayoutShortcut({ key: '0' }, wall), 'auto')
  assert.equal(matchLayoutShortcut({ key: '1' }, wall), 1)
  assert.equal(matchLayoutShortcut({ key: '2' }, wall), 4)
  assert.equal(matchLayoutShortcut({ key: '3' }, wall), 8)
  assert.equal(matchLayoutShortcut({ key: '4' }, wall), 16)
  assert.equal(matchLayoutShortcut({ key: '5' }, wall), 32)
  assert.equal(matchLayoutShortcut({ key: '6' }, wall), null)

  // Disabled in Studio Mode, modals, editable controls, or with modifiers
  assert.equal(matchLayoutShortcut({ key: '1' }, { ...wall, studioActive: true }), null)
  assert.equal(matchLayoutShortcut({ key: '1' }, { ...wall, inEditable: true }), null)
  assert.equal(matchLayoutShortcut({ key: '1' }, { ...wall, modalOpen: true }), null)
  assert.equal(matchLayoutShortcut({ key: '1', metaKey: true }, wall), null)
  assert.equal(matchLayoutShortcut({ key: '1', ctrlKey: true }, wall), null)
})

test('sidebar tab helpers preserve workflow order and validate persisted values', () => {
  assert.deepEqual(SIDEBAR_TABS.map(t => t.id), ['sources', 'danmaku', 'audio', 'quality'])
  assert.equal(DEFAULT_SIDEBAR_TAB, 'sources')
  assert.equal(parseSidebarTab('audio'), 'audio')
  assert.equal(parseSidebarTab('invalid'), 'sources')
  assert.equal(parseSidebarTab(null), 'sources')

  const bag = new Map<string, string>()
  const storage = {
    getItem: (key: string) => bag.get(key) ?? null,
    setItem: (key: string, value: string) => { bag.set(key, value) },
  }
  assert.equal(loadSidebarTab(storage), 'sources')
  saveSidebarTab('quality', storage)
  assert.equal(bag.get(SIDEBAR_TAB_STORAGE_KEY), 'quality')
  assert.equal(loadSidebarTab(storage), 'quality')
})
