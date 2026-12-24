import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  defaultSetup,
  isHighlightedDanmaku,
  mergeMessages,
  messageKey,
  parseHighlightUidInput,
  parseSetup,
} from '../src/danmaku-setup.ts'
import type { LiveMessage } from '../src/live-danmaku.ts'

test('uid highlight: empty by default and validates/dedups string UIDs without coercing long digits', () => {
  assert.deepEqual(defaultSetup.highlightUids, [])
  assert.deepEqual(parseSetup({}).highlightUids, [])
  const longUid = '12345678901234567890'
  const parsed = parseSetup({
    highlightUids: [' 10086 ', longUid, '10086', '0123', '0', 'abc', 10086, '123456789012345678901'],
  })
  assert.deepEqual(parsed.highlightUids, ['10086', longUid])
})

test('uid highlight: input parser accepts newline, spaces, commas and reports invalid tokens', () => {
  const longUid = '90071992547409931234'
  const result = parseHighlightUidInput(` 42, ${longUid}，42\n  777; 0  bad\t888 `)
  assert.deepEqual(result.uids, ['42', longUid, '777', '888'])
  assert.deepEqual(result.invalid, ['0', 'bad'])
})

test('uid highlight: matches ordinary danmaku from configured UIDs only', () => {
  const uids = new Set(['42', '90071992547409931234'])
  assert.equal(isHighlightedDanmaku({ senderUid: '42' }, uids), true)
  assert.equal(isHighlightedDanmaku({ senderUid: '90071992547409931234' }, uids), true)
  assert.equal(isHighlightedDanmaku({ senderUid: '99' }, uids), false)
  assert.equal(isHighlightedDanmaku({}, uids), false)
  assert.equal(isHighlightedDanmaku({ senderUid: '42', amount: 30 }, uids), false)
})

test('uid highlight: merging keeps marked UID separate from unmarked and other marked senders', () => {
  const highlightUids = new Set(['42', '77'])
  const base: Omit<LiveMessage, 'id' | 'occurredAt' | 'sender' | 'senderUid'> = { roomId: '1001', text: '草' }
  // Feed order is newest-first
  const messages: LiveMessage[] = [
    { ...base, id: '5', occurredAt: 500, sender: '观众丁', senderUid: '99' },
    { ...base, id: '4', occurredAt: 400, sender: '主播乙', senderUid: '77' },
    { ...base, id: '3', occurredAt: 300, sender: '主播甲', senderUid: '42' },
    { ...base, id: '2', occurredAt: 200, sender: '主播甲', senderUid: '42' },
    { ...base, id: '1', occurredAt: 100, sender: '观众丙', senderUid: '88' },
  ]

  // Without highlightUids, all 5 merge into 1 group (existing unmarked behavior)
  assert.deepEqual(mergeMessages(messages, true, false).map(g => g.count), [5])

  // With highlightUids, unmarked (1 & 5) merge together (count 2), UID 42 (2 & 3) merge together (count 2), UID 77 stays separate (count 1)
  const merged = mergeMessages(messages, true, false, highlightUids)
  assert.deepEqual(
    merged.map(g => ({ id: g.message.id, uid: g.message.senderUid, count: g.count })),
    [
      { id: '5', uid: '99', count: 2 },
      { id: '4', uid: '77', count: 1 },
      { id: '3', uid: '42', count: 2 },
    ],
  )

  // Keys are distinct across unmarked and marked UIDs, and compatible with guardColors
  assert.notEqual(messageKey(messages[0], true, highlightUids), messageKey(messages[2], true, highlightUids))
  assert.notEqual(messageKey(messages[1], true, highlightUids), messageKey(messages[2], true, highlightUids))
  assert.equal(messageKey(messages[0], false, highlightUids), messageKey(messages[4], false, highlightUids))
})
