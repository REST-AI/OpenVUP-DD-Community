import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nextAutoJoinWall, type AutoJoinRoom, type AutoJoinStatus, type AutoJoinWall } from '../src/auto-join.ts'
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

test('legacy setup has no automatic joins and saved choices only contain valid distinct room IDs', () => {
  assert.deepEqual(parseSetup({}).autoJoin, [])
  assert.equal(parseSetup({}).autoJoinReviewed, false)
  assert.deepEqual(parseSetup({ autoJoin: ['101', 'bad', '101', '102', 103] }).autoJoin, ['101', '102'])
})
