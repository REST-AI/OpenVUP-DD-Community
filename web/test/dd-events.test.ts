import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyValueTier,
  formatRmb,
  formatGiftAmounts,
  eventValueRmb,
  isApplePlatform,
  matchGlobalShortcut,
  parseSpotlightQuery,
  pulseLifetimeMs,
  shortcutLabels,
  shouldTriggerRoomPulse,
} from '../src/dd-events.ts'

test('classifyValueTier assigns S/A/B/C tiers faithfully by RMB amount and identity', () => {
  assert.equal(classifyValueTier({ amountRmb: 500, kind: 'superchat' }), 'S')
  assert.equal(classifyValueTier({ amountRmb: 1998, kind: 'guard' }), 'S')
  assert.equal(classifyValueTier({ amountRmb: 198, kind: 'guard' }), 'A')
  assert.equal(classifyValueTier({ amountRmb: 100, kind: 'gift' }), 'A')
  assert.equal(classifyValueTier({ amountRmb: 30, kind: 'superchat' }), 'B')
  assert.equal(classifyValueTier({ amountRmb: 9.9, kind: 'gift' }), 'B')
  assert.equal(classifyValueTier({ amountRmb: 0, kind: 'danmaku', isHost: true }), 'B')
  assert.equal(classifyValueTier({ amountRmb: 0, kind: 'entry', isWatchedUid: true }), 'B')
  assert.equal(classifyValueTier({ amountRmb: 0, kind: 'danmaku' }), 'C')
  assert.equal(classifyValueTier({ amountRmb: 0, kind: 'gift' }), 'C')
})

test('shouldTriggerRoomPulse filters sub-100 RMB gifts while surfacing S/A, SCs, guards, and watched UIDs', () => {
  assert.equal(shouldTriggerRoomPulse({ tier: 'S', amountRmb: 500, kind: 'superchat' }), true)
  assert.equal(shouldTriggerRoomPulse({ tier: 'A', amountRmb: 198, kind: 'guard' }), true)
  assert.equal(shouldTriggerRoomPulse({ tier: 'B', amountRmb: 30, kind: 'superchat' }), true)
  assert.equal(shouldTriggerRoomPulse({ tier: 'B', amountRmb: 12, kind: 'gift' }), false)
  assert.equal(shouldTriggerRoomPulse({ tier: 'B', amountRmb: 1, kind: 'gift' }), false)
  assert.equal(shouldTriggerRoomPulse({ tier: 'B', amountRmb: 0, kind: 'danmaku', isWatchedUid: true }), true)
  assert.equal(shouldTriggerRoomPulse({ tier: 'B', amountRmb: 0, kind: 'danmaku', isHost: true }), true)
  assert.equal(shouldTriggerRoomPulse({ tier: 'C', amountRmb: 0, kind: 'danmaku' }), false)
  assert.equal(pulseLifetimeMs('S'), 45_000)
  assert.equal(pulseLifetimeMs('A'), 18_000)
})

test('uses the larger of prize face value and paid amount without changing either label', () => {
  const small = { kind: 'gift' as const, amountRmb: 150, giftFaceValueRmb: 2 }
  assert.equal(classifyValueTier(small), 'A')
  assert.equal(classifyValueTier({ ...small, amountRmb: 15, giftFaceValueRmb: 0 }), 'B')
  assert.equal(classifyValueTier({ ...small, amountRmb: 0, giftFaceValueRmb: 0, fromBox: true }), 'B')
  assert.equal(eventValueRmb({ ...small, giftPaymentUnknown: true }), 2)
  assert.equal(shouldTriggerRoomPulse({ ...small, tier: classifyValueTier(small) }), true)
  assert.equal(formatGiftAmounts(small), '面值 ¥2 · 计入 ¥150')
  assert.equal(formatGiftAmounts({ amountRmb: 0, giftFaceValueRmb: 2233, giftPaymentUnknown: true }), '面值 ¥2,233 · 计入 未知')
  assert.equal(formatGiftAmounts({ amountRmb: 15 }), '¥15')
  assert.equal(eventValueRmb({ kind: 'gift', amountRmb: 15 }), 15)
})

test('formatRmb renders integer and fractional RMB cleanly', () => {
  assert.equal(formatRmb(500), '¥500')
  assert.equal(formatRmb(1998), '¥1,998')
  assert.equal(formatRmb(9.9), '¥9.9')
  assert.equal(formatRmb(1.25), '¥1.25')
})

test('parseSpotlightQuery parses UIDs, RMB thresholds, categories, room filters, and keywords', () => {
  const bareUid = parseSpotlightQuery('38291045')
  assert.equal(bareUid.uid, '38291045')
  assert.deepEqual(bareUid.keywords, [])

  const prefixedUid = parseSpotlightQuery('uid:9007199254740993 安可')
  assert.equal(prefixedUid.uid, '9007199254740993')
  assert.deepEqual(prefixedUid.keywords, ['安可'])

  const highValue = parseSpotlightQuery('¥>=100 生日快乐')
  assert.equal(highValue.minAmount, 100)
  assert.deepEqual(highValue.keywords, ['生日快乐'])

  const scOnly = parseSpotlightQuery('SC >=500')
  assert.deepEqual(scOnly.kinds, ['superchat'])
  assert.equal(scOnly.minAmount, 500)

  const tagged = parseSpotlightQuery('#舰长 room:9001')
  assert.deepEqual(tagged.kinds, ['guard'])
  assert.equal(tagged.roomQuery, '9001')
})

test('cross-platform shortcuts adapt to macOS and Windows while avoiding OS/browser conflicts', () => {
  assert.equal(isApplePlatform('MacIntel'), true)
  assert.equal(isApplePlatform('Win32'), false)
  assert.equal(shortcutLabels(true).spotlight, '⌘K')
  assert.equal(shortcutLabels(false).spotlight, 'Ctrl+K')
  assert.equal(shortcutLabels(true).studioToggle, '⌥S')
  assert.equal(shortcutLabels(false).studioToggle, 'Alt+S')

  // macOS Cmd+K works, Ctrl+K does not hijack macOS Emacs kill-line
  assert.equal(
    matchGlobalShortcut({ key: 'k', metaKey: true }, { apple: true, inEditable: true, modalOpen: false, studioActive: false }),
    'spotlight',
  )
  // Windows Ctrl+K works even inside inputs
  assert.equal(
    matchGlobalShortcut({ key: 'k', ctrlKey: true }, { apple: false, inEditable: true, modalOpen: false, studioActive: false }),
    'spotlight',
  )

  // Cmd+M (macOS minimize) and Ctrl+M (browser mute) are NEVER hijacked
  assert.equal(
    matchGlobalShortcut({ key: 'm', code: 'KeyM', metaKey: true }, { apple: true, inEditable: false, modalOpen: false, studioActive: false }),
    null,
  )
  assert.equal(
    matchGlobalShortcut({ key: 'm', code: 'KeyM', ctrlKey: true }, { apple: false, inEditable: false, modalOpen: false, studioActive: false }),
    null,
  )

  // Single-key M and Option+M ('µ' with KeyM on macOS) / Alt+M on Windows trigger marker when not editing
  assert.equal(
    matchGlobalShortcut({ key: 'm', code: 'KeyM' }, { apple: false, inEditable: false, modalOpen: false, studioActive: false }),
    'marker',
  )
  assert.equal(
    matchGlobalShortcut({ key: 'µ', code: 'KeyM', altKey: true }, { apple: true, inEditable: false, modalOpen: false, studioActive: false }),
    'marker',
  )
  assert.equal(
    matchGlobalShortcut({ key: 'm', code: 'KeyM' }, { apple: false, inEditable: true, modalOpen: false, studioActive: false }),
    null,
  )

  // Studio toggle (Option+S / Alt+S) and Studio room bracket navigation ([ / ])
  assert.equal(
    matchGlobalShortcut({ key: 'ß', code: 'KeyS', altKey: true }, { apple: true, inEditable: false, modalOpen: false, studioActive: false }),
    'studio-toggle',
  )
  assert.equal(
    matchGlobalShortcut({ key: '[' }, { apple: false, inEditable: false, modalOpen: false, studioActive: true }),
    'studio-prev-room',
  )
  assert.equal(
    matchGlobalShortcut({ key: ']' }, { apple: false, inEditable: false, modalOpen: false, studioActive: true }),
    'studio-next-room',
  )
  assert.equal(
    matchGlobalShortcut({ key: '[' }, { apple: false, inEditable: false, modalOpen: false, studioActive: false }),
    null,
  )
})

test('Alt+S exits Studio while editing on Windows without stealing Option+S, modal or repeat events', () => {
  const key = { key: 's', code: 'KeyS', altKey: true }
  const state = { studioActive: true, inEditable: true, modalOpen: false, apple: false }
  assert.equal(matchGlobalShortcut(key, state), 'studio-toggle')
  for (const override of [{ apple: true }, { modalOpen: true }, { studioActive: false }]) {
    assert.equal(matchGlobalShortcut(key, { ...state, ...override }), null)
  }
  assert.equal(matchGlobalShortcut({ ...key, repeat: true }, state), null)
})
