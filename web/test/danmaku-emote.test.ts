import assert from 'node:assert/strict'
import test from 'node:test'
import { visibleEmoteTransform } from '../src/danmaku-emote.ts'

function rectangle(x: number, y: number, width: number, height: number) {
  const data = new Uint8ClampedArray(64 * 64 * 4)
  for (let i = y; i < y + height; i++) {
    for (let j = x; j < x + width; j++) data[(64 * i + j) * 4 + 3] = 255
  }
  return data
}

test('full frames, wide artwork, empty images and isolated pixels stay intact', () => {
  for (const data of [rectangle(0, 0, 64, 64), rectangle(0, 16, 64, 32),
    rectangle(0, 0, 0, 0), rectangle(32, 32, 1, 1)]) {
    assert.equal(visibleEmoteTransform(data), '')
  }
})

test('transparent margins are normalized uniformly with padding and a 2x limit', () => {
  const pixels = rectangle(12, 17, 40, 30)
  pixels[3] = 8
  assert.equal(visibleEmoteTransform(pixels), `translate(0%, 0%) scale(${64 / 42})`)
  assert.equal(visibleEmoteTransform(rectangle(4, 36, 24, 24)), 'translate(50%, -50%) scale(2)')
})
