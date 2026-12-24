import assert from 'node:assert/strict'
import test from 'node:test'
import { changeGroups, changeMembers, eligibleMembers } from '../src/collaboration.ts'
import { maxLiveRooms } from '../src/live-danmaku.ts'

test('available rooms exclude other groups and retain disconnected members only for their own editor', () => {
  const live = ['1', '2', '3', '4', '5']
  const saved = [['1', '2', '9'], ['3', '4']]
  assert.deepEqual(eligibleMembers(live, saved, null), ['5'])
  assert.deepEqual(eligibleMembers(live, saved, ['1', '2', '9']), ['1', '2', '5', '9'])
  assert.deepEqual(eligibleMembers(live, saved, ['3', '4']), ['3', '4', '5'])
})

test('clicks and drops change the working copy without duplicating rooms or mutating the saved order', () => {
  const original = ['2', '1', '3']
  const added = changeMembers(original, { kind: 'add', id: '4' })
  assert.deepEqual(changeMembers(added, { kind: 'add', id: '1' }), added)
  assert.deepEqual(changeMembers(added, { kind: 'remove', id: '2' }), ['1', '3', '4'])
  assert.deepEqual(changeMembers(original, { kind: 'replace', target: '1', id: '4' }), ['2', '4', '3'])
  assert.deepEqual(changeMembers(original, { kind: 'replace', target: '1', id: '2' }), original)
  assert.deepEqual(original, ['2', '1', '3'])
})

test('one commit updates only the edited group even if its first member changed or groups were reordered', () => {
  const groups = [['3', '4'], ['1', '2']]
  const edit = changeGroups(groups, ['1', '2'], ['5', '2'])
  assert.deepEqual(edit, [['3', '4'], ['5', '2']])
  assert.deepEqual(changeGroups(edit, ['5', '2'], null), [['3', '4']])
  assert.deepEqual(changeGroups(groups, null, ['5', '6']), [...groups, ['5', '6']])
  assert.deepEqual(groups, [['3', '4'], ['1', '2']])
})

test('stale saves, stale dissolves, conflicts, duplicates and singletons cannot overwrite a group', () => {
  const groups = [['1', '5'], ['3', '4']]
  assert.equal(changeGroups(groups, ['1', '2'], null), groups)
  assert.equal(changeGroups(groups, ['1', '2'], ['1', '6']), groups)
  for (const invalid of [['3', '5'], ['1'], [], ['5', '5']]) {
    assert.equal(changeGroups(groups, ['1', '5'], invalid), groups)
    assert.equal(changeGroups(groups, null, invalid), groups)
  }
})

test('a full group allows a swap but not a seventeenth member or a seventeenth group', () => {
  const full = Array.from({ length: maxLiveRooms }, (_, i) => String(i + 1))
  assert.equal(changeMembers(full, { kind: 'add', id: '17' }), full)
  assert.deepEqual(changeMembers(full, { kind: 'replace', id: '17', target: '1' }), ['17', ...full.slice(1)])
  assert.deepEqual(changeGroups([], null, [...full, '17']), [])
  const groups = full.map(id => [id, id + '99'])
  assert.equal(changeGroups(groups, null, ['17', '18']), groups)
})
