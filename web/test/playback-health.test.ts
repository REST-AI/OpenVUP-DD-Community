import assert from 'node:assert/strict'
import test from 'node:test'
import { PlaybackHealth, type PlaybackSample } from '../src/playback-health.ts'

function clock() {
  const health = new PlaybackHealth()
  health.reset(0)
  const tick = (second: number, time: number, extra?: Partial<PlaybackSample>) =>
    health.sample(second * 1000, { time, started: true, paused: false, failed: false, ...extra })
  return { health, tick }
}

test('continuous 5 fps and healthy video without frame counters never need a restart', () => {
  const { tick } = clock()
  for (let i = 0; i < 90; i++) {
    const action = tick(i, i, i < 45 ? { presented: i * 5 } : {})
    assert.ok(action === 'wait' || action === 'healthy')
  }
})

test('freeze, dropped-only video and one frame every three seconds escalate after 5s and 8s', () => {
  for (const sample of [
    (i: number) => ({ time: 0, presented: 100 }),
    (i: number) => ({ time: i, presented: 100 }),
    (i: number) => ({ time: Math.floor(i / 3) * .2, presented: 10 + Math.floor(i / 3) }),
    (i: number) => ({ time: Math.floor(i / 12), presented: undefined }),
  ]) {
    const { tick } = clock()
    const actions = Array.from({ length: 9 }, (_, i) => tick(i, sample(i).time, sample(i)))
    assert.deepEqual(actions, ['wait', 'wait', 'wait', 'wait', 'wait', 'resume', 'wait', 'wait', 'refresh'])
  }
})

test('a 5s stall can recover on the same player and a live-edge jump is not steady progress', () => {
  const { tick } = clock()
  for (let i = 0; i <= 5; i++) tick(i, 0)
  assert.equal(tick(6, 55), 'wait')
  assert.equal(tick(7, 56), 'healthy')
  assert.equal(tick(8, 57), 'healthy')
})

test('three brief stalls in 30 seconds recover, an isolated delay does not', () => {
  const { tick } = clock()
  const stalls = new Set([1, 2, 3, 10, 11, 12, 20, 21])
  let time = 0
  for (let i = 0; i <= 21; i++) {
    if (!stalls.has(i)) time++
    assert.equal(tick(i, time) === 'refresh', i === 21)
  }
})

test('startup grace, wake and binding reset discard stale progress', () => {
  const { tick, health } = clock()
  assert.equal(tick(14, 0, { started: false }), 'wait')
  assert.equal(tick(15, 0, { started: false }), 'refresh')
  health.reset(99_000)
  assert.equal(tick(100, 0), 'wait')
  assert.equal(tick(101, 0), 'wait')
})

test('failed replacements back off across generations, stable playback and manual retries reset the budget', () => {
  const { health, tick } = clock()
  let now = 0
  for (const delay of [6, 12, 30, 60, 60]) {
    assert.equal(tick(now, 0, { failed: true }), 'refresh')
    health.attempted(now * 1000, false)
    health.reset(now * 1000)
    assert.equal(health.remaining(now * 1000), delay)
    now += delay
    assert.equal(tick(now - 1, 0, { failed: true }), 'backoff')
  }
  health.attempted(now * 1000, false)
  health.reset(now * 1000)
  for (let i = 0; i <= 20; i++) tick(now + i, i)
  assert.equal(tick(now + 21, 20, { failed: true }), 'refresh')
  health.attempted((now + 21) * 1000, false)
  assert.equal(health.remaining((now + 21) * 1000), 6)
  health.attempted((now + 22) * 1000, true)
  assert.equal(health.remaining((now + 22) * 1000), 6)
})

test('one-second stalls accumulate even when a frame arrives between them', () => {
  const { tick } = clock()
  for (let i = 0; i <= 16; i++) {
    assert.equal(tick(i, Math.ceil(i / 2)) === 'refresh', i === 16)
  }
})

test('a resolved early stall cannot skip the in-place recovery stage on a later freeze', () => {
  const { tick } = clock()
  tick(0, 0)
  tick(1, 0)
  for (let i = 2; i <= 5; i++) tick(i, i - 1)
  for (let i = 6; i <= 9; i++) assert.equal(tick(i, 4), 'wait')
  assert.equal(tick(10, 4), 'resume')
  assert.equal(tick(13, 4), 'refresh')
})

test('old losses cannot turn a single bad tick after recovery into a fresh lookup', () => {
  const { tick } = clock()
  let time = 0
  for (let i = 0; i <= 25; i++) {
    if (!(i >= 1 && i <= 4) && !(i >= 9 && i <= 12) && i !== 18 && i !== 25) time++
    assert.notEqual(tick(i, time), 'refresh', 'second ' + i)
  }
})

test('a failed lookup consumes old episodes but a continuous freeze still retries', () => {
  for (const resumed of [true, false]) {
    const { tick, health } = clock()
    let time = 0
    for (let i = 0; i <= 16; i++) {
      if (i === 0 || (i > 3 && i < 8) || (i > 10 && i < 15)) time++
      assert.equal(tick(i, time) === 'refresh', i === 16)
    }
    health.attempted(16_000, false)
    for (let i = 17; i <= 24; i++) {
      if (resumed && i <= 22) time++
      const action = tick(i, time)
      if (resumed || i < 22) assert.notEqual(action, 'refresh', 'second ' + i)
      else assert.equal(action, 'refresh')
    }
  }
})
