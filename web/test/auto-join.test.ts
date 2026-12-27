import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initialLookupStates, nextAutoJoinWall, type AutoJoinRoom, type AutoJoinStatus, type AutoJoinWall } from '../src/auto-join.ts'
import { parseSetup } from '../src/danmaku-setup.ts'
import type { LiveChannel } from '../src/live-danmaku.ts'

const open = (id: string): LiveChannel => ({ id, name: id, title: '', live: true, playback: 'https://example.test/live.m3u8' })
const manual = { id: 'manual', bili: open('9') }
const limits = { rooms: 2, bili: 2 }
const create = (bili: LiveChannel, autoJoinOrder: number): AutoJoinRoom => ({ id: bili.id, bili, autoJoinOrder })
const initial: AutoJoinWall<AutoJoinRoom> = { rooms: [manual], handled: new Set(), order: 0 }

test('opts in explicitly, rotates the oldest auto room, and rejoins only after a confirmed offline transition', () => {
  const enabled = new Set(['1', '2'])
  const update = (wall: AutoJoinWall<AutoJoinRoom>, status: AutoJoinStatus, rooms: string[]) =>
    nextAutoJoinWall(wall, enabled, status, rooms.map(open), limits, create)
  let wall = update(initial, { '1': true, '3': true }, ['1', '3'])
  assert.deepEqual(wall.rooms.map(room => room.id), ['manual', '1'])
  wall = update(wall, { '1': true, '2': true }, ['1', '2'])
  assert.deepEqual(wall.rooms.map(room => room.id), ['manual', '2'])
  assert.strictEqual(wall.rooms[0], manual)
  assert.strictEqual(update(wall, { '1': true, '2': null }, ['1']), wall)
  wall = update(wall, { '1': true, '2': false }, ['1'])
  assert.deepEqual(wall.rooms.map(room => room.id), ['manual'])
  wall = update(wall, { '1': false }, [])
  assert.deepEqual(update(wall, { '1': true }, ['1']).rooms.map(room => room.id), ['manual', '1'])
})

test('keeps an unadmitted candidate eligible if every slot is occupied manually', () => {
  const enabled = new Set(['1'])
  const onlyOne = { rooms: 1, bili: 2 }
  assert.strictEqual(nextAutoJoinWall(initial, enabled, { '1': true }, [open('1')], onlyOne, create), initial)
  const available = { ...initial, rooms: [] }
  assert.deepEqual(nextAutoJoinWall(available, enabled, { '1': true }, [open('1')], onlyOne, create).rooms.map(room => room.id), ['1'])
})

test('a follow hint only probes unknown checked rooms and cannot admit a stale stream', () => {
  const ids = ['1', '2', '3']
  const observed = { '1': false, '2': null }
  const status = initialLookupStates(ids, observed, new Set([...ids, '4']))
  assert.deepEqual(status, { '1': false, '2': true, '3': true })
  assert.equal(observed['2'], null)
  const replies = [open('1'), { ...open('2'), live: false }, { ...open('3'), playback: undefined }, open('4')]
  assert.strictEqual(nextAutoJoinWall(initial, new Set(ids), status, replies, limits, create), initial)
})

test('a restored slot can receive its stream at capacity without counting as a rotated auto room', () => {
  const enabled = new Set(['1'])
  const status = { '1': true }
  const waiting = { id: '1', restoringPlayback: true, bili: { ...open('1'), playback: undefined } }
  const wall: AutoJoinWall<AutoJoinRoom> = { ...initial, rooms: [manual, waiting] }
  const polled = nextAutoJoinWall(wall, enabled, status, [], limits, create)
  assert.equal(polled.handled.has('1'), false)
  const ready = nextAutoJoinWall(polled, enabled, status, [open('1'), open('1')], limits, create)
  assert.equal(ready.rooms.length, 2)
  assert.equal(ready.rooms[0], manual)
  assert.equal(ready.rooms[1].bili?.playback, open('1').playback)
  assert.equal(ready.rooms[1].autoJoinOrder, undefined)
  assert.equal(ready.order, 0)
  assert.equal(ready.handled.has('1'), true)
  assert.strictEqual(nextAutoJoinWall(ready, enabled, status, [open('1')], limits, create), ready)
})

test('legacy setup has no automatic joins and saved choices only contain valid distinct room IDs', () => {
  assert.deepEqual(parseSetup({}).autoJoin, [])
  assert.equal(parseSetup({}).autoJoinReviewed, false)
  assert.deepEqual(parseSetup({ autoJoin: ['101', 'bad', '101', '102', 103] }).autoJoin, ['101', '102'])
})
