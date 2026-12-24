import assert from 'node:assert/strict'
import { test } from 'node:test'
import { danmakuBodyColor } from '../src/danmaku-body-color.ts'
import { defaultSetup, mergeMessages, parseSetup, presentationPatch, setupForRoom } from '../src/danmaku-setup.ts'
import { sanitizeBodyColorFields, type LiveMessage } from '../src/live-danmaku.ts'

test('body color: off by default and for legacy setups; persisted preference round-trips', () => {
  assert.equal(defaultSetup.guardColors, false)
  assert.equal(parseSetup({}).guardColors, false)
  assert.equal(parseSetup({ guardColors: 'yes' }).guardColors, false)
  assert.equal(parseSetup({ guardColors: true }).guardColors, true)
  assert.equal(parseSetup({ roomOverrides: { '1001': { guardColors: true } } }).roomOverrides['1001'].guardColors, true)
})

test('body color: only own-room guard colors the body, ignoring source RGB', () => {
  assert.equal(danmakuBodyColor({ textColor: 0xff0000, guardLevel: 3 }, false), undefined)
  assert.equal(danmakuBodyColor({ textColor: 0xff0000, guardLevel: 3 }, true), 'var(--danmaku-guard-3)')
  assert.equal(danmakuBodyColor({ textColor: 0x0000ff }, true), undefined)
  assert.match(danmakuBodyColor({ textColor: 0xffffff, guardLevel: 1 }, true)!, /--danmaku-guard-1/)
  assert.match(danmakuBodyColor({ guardLevel: 2 }, true)!, /--danmaku-guard-2/)
  assert.match(danmakuBodyColor({ guardLevel: 3 }, true)!, /--danmaku-guard-3/)
  assert.equal(danmakuBodyColor({ textColor: 0xffffff }, true), undefined)
  assert.equal(danmakuBodyColor({}, true), undefined)
  assert.equal(danmakuBodyColor({ textColor: 0xff0000, guardLevel: 1, amount: 30 }, true), undefined)
})

test('body color: malformed wire values are dropped at the browser boundary', () => {
  const bad = { text: 'x', textColor: 0x1000000, guardLevel: 4 } as never
  assert.deepEqual(sanitizeBodyColorFields(bad), { text: 'x' })
  const mixed = { text: 'x', textColor: '16711680', guardLevel: 2 } as never
  assert.deepEqual(sanitizeBodyColorFields(mixed), { text: 'x', guardLevel: 2 })
  const good = { text: 'x', textColor: 0, guardLevel: 1 as const }
  assert.equal(sanitizeBodyColorFields(good), good)
  assert.equal(danmakuBodyColor({ textColor: 1.5, guardLevel: 0 } as never, true), undefined)
})


test('body color: identical text only merges across identities when the colors agree', () => {
  const ordinary = { id: 'ordinary', roomId: '1001', text: '正文', occurredAt: 1 }
  const captain = { ...ordinary, id: 'captain', occurredAt: 2, guardLevel: 3 as const }
  const rgb = { ...captain, id: 'rgb', occurredAt: 3, textColor: 0x975ef9 }
  const matchingRgb = { ...ordinary, id: 'same-rgb', occurredAt: 4, textColor: 0x975ef9 }
  const multiline = { ...ordinary, id: 'multiline', occurredAt: 5, text: '正文\n#975ef9' }
  const messages = [multiline, matchingRgb, rgb, captain, ordinary]
  assert.deepEqual(mergeMessages(messages, true).map(group => group.count), [1, 4])
  assert.deepEqual(mergeMessages(messages, true, true).map(group => group.count), [1, 2, 2])
})

test('visible medals distinguish merged comments even when guard colors are off', () => {
  const first = { id: '1', roomId: '1001', text: '好听', occurredAt: 1 }
  const messages = [
    { ...first, id: '4', medal: { name: '小花', level: 2 } },
    { ...first, id: '3', medal: { name: '小花', level: 2 } },
    { ...first, id: '2', medal: { name: '小花', level: 1 } },
    first,
  ]
  assert.equal(mergeMessages(messages, true).length, 1)
  assert.deepEqual(mergeMessages(messages, true, false, undefined, undefined, true).map(row => row.count), [2, 1, 1])
})

test('room color and medal controls preserve other room preferences and global defaults', () => {
  const setup = parseSetup({ showMedal: true, roomOverrides: { '1001': { size: 24 }, '1002': { showMedal: false } } })
  const next = parseSetup({ ...setup, ...presentationPatch(setup, '1001', { guardColors: true }) })
  assert.equal(setupForRoom(next, '1001').size, 24)
  assert.equal(setupForRoom(next, '1001').guardColors, true)
  assert.equal(setupForRoom(next, '1001').showMedal, true)
  assert.equal(setupForRoom(next, '1002').showMedal, false)
  assert.equal(next.guardColors, false)
})
