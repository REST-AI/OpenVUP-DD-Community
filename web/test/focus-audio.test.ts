import assert from 'node:assert/strict'
import { test } from 'node:test'
import { backgroundPans, conversationPans, focusAudioPlan, levelingGain, roomAudioContent, type VoiceCandidate } from '../src/focus-audio.ts'
import { estimatePitch } from '../src/voice-profile.ts'

test('reserves two distinct foreground sources and offers only one background talk room per group', () => {
  const rooms = [
    { id: 'host', group: 'a', content: 'chat' },
    { id: 'host-copy', group: 'a', content: 'chat' },
    { id: 'cohost', content: 'singing' },
    { id: 'talk1', group: 'b', content: 'chat' },
    { id: 'talk2', group: 'b', content: 'chat' },
    { id: 'song', content: 'singing' },
    { id: 'game', content: 'other' },
  ] as const
  const plan = focusAudioPlan(rooms, 'host', ['host', 'host-copy', 'cohost'], new Set(['talk1']))
  assert.equal(plan.focus, 'host')
  assert.equal(plan.secondary, 'cohost')
  assert.deepEqual([...plan.conversations], [['talk2', 'b']])
  const unmuted = focusAudioPlan(rooms, 'host', ['host', 'cohost'], new Set())
  assert.deepEqual([...unmuted.conversations], [['talk1', 'b'], ['talk2', 'b']])
  assert.ok(conversationPans([{ id: 'talk2', group: unmuted.conversations.get('talk2') }], new Map()).has('talk2'))
  assert.equal(conversationPans([{ id: 'talk1', group: 'b' }, { id: 'talk2', group: 'b' }], new Map()).size, 1)
  assert.equal(roomAudioContent('先唱歌再聊天'), 'singing')
  assert.equal(roomAudioContent('今晚杂谈'), 'chat')
  assert.equal(roomAudioContent('今晚杂谈', 'singing'), 'singing')
  assert.equal(roomAudioContent('王者联动'), 'other')
})

test('assigns at most one conversation per ear, retains active sides and honors a manual side', () => {
  const candidates = ['a', 'b', 'c', 'd'].map(id => ({ id }))
  const last = new Map([['b', 1], ['c', -1]] as const)
  assert.deepEqual(conversationPans(candidates, last), last)
  assert.deepEqual(conversationPans(candidates, last, new Map([['a', -1], ['d', -1]])), new Map([['a', -1], ['b', 1]]))
  const contrasting = [{ id: 'pitched', pitch: 190, spectrum: [1] }, { id: 'unpitched', spectrum: [0, 1] }]
  assert.deepEqual([...conversationPans(contrasting, new Map()).values()].sort(), [-1, 1])
})

test('puts a pair from each pitch range on opposite sides and excludes the focus', () => {
  const sources = [104, 121, 184, 206, 271, 297].map((pitch, index) => ({ id: String(index), pitch }))
  const pans = backgroundPans([...sources, { id: 'focus', pitch: 200 }], 'focus', new Map())
  assert.equal(pans.size, 6)
  assert.equal(pans.has('focus'), false)
  for (let index = 0; index < sources.length; index += 2) {
    assert.deepEqual([pans.get(sources[index].id), pans.get(sources[index + 1].id)].sort(), [-1, 1])
  }
  assert.deepEqual(backgroundPans(sources.reverse(), 'focus', pans), pans)
})

test('orients pitch pairs so that brighter and warmer tracks are spread across ears', () => {
  const warm = [.65, .25, .05, .02, .02, .01]
  const bright = [.05, .05, .05, .15, .30, .40]
  const sources: VoiceCandidate[] = [
    { id: 'low-warm', pitch: 112, spectrum: warm }, { id: 'low-bright', pitch: 128, spectrum: bright },
    { id: 'high-warm', pitch: 251, spectrum: warm }, { id: 'high-bright', pitch: 275, spectrum: bright },
  ]
  const pans = backgroundPans(sources, undefined, new Map())
  assert.equal(pans.get('low-warm'), pans.get('high-bright'))
  assert.equal(pans.get('low-bright'), pans.get('high-warm'))
})

test('covers the full relative range when all speaking sources have high absolute pitches', () => {
  const sources = [229, 249, 256, 283, 285, 289, 301, 331, 351].map(pitch => ({ id: String(pitch), pitch }))
  const pans = backgroundPans(sources, undefined, new Map())
  for (const pair of [[229, 249], [283, 285], [331, 351]]) {
    assert.deepEqual(pair.map(pitch => pans.get(String(pitch))).sort(), [-1, 1])
  }
  assert.equal(pans.size, 6)
})

test('keeps speaking sources in their existing ears when an eligible voice stops', () => {
  const sides = new Map([['one', -1], ['two', 1]] as const)
  const sources = [{ id: 'one' }, { id: 'two' }, { id: 'new' }, { id: 'extra' }]
  assert.deepEqual(backgroundPans(sources, undefined, sides), sides)
  assert.deepEqual(backgroundPans(sources, 'one', sides), new Map([['new', -1], ['two', 1]]))
  assert.deepEqual(backgroundPans([sources[1]], undefined, sides), new Map([['two', 1]]))
  assert.equal(backgroundPans([], undefined, sides).size, 0)
})

test('estimates voiced pitch across ranges and rejects silence', () => {
  const rate = 48_000
  const samples = new Float32Array(4096)
  assert.equal(estimatePitch(samples, rate), undefined)
  for (const hz of [103, 188, 293]) {
    for (let i = 0; i < samples.length; i++) {
      const phase = 2 * Math.PI * hz * i / rate
      samples[i] = Math.sin(phase) * .2 + Math.sin(2 * phase) * .3 + Math.sin(3 * phase) * .05
    }
    assert.ok(Math.abs((estimatePitch(samples, rate) ?? 0) - hz) < 3)
  }
})

test('levels quiet and loud sources with bounded gain and never boosts unmeasured silence', () => {
  assert.equal(levelingGain(undefined), 1)
  assert.equal(levelingGain(0), 1)
  assert.equal(levelingGain(.025), 4)
  assert.equal(levelingGain(.105), 1)
  assert.equal(levelingGain(.85), .35)
})
