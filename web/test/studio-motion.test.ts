import assert from 'node:assert/strict'
import { test } from 'node:test'
import { containFrames, paneTransform } from '../src/studio-motion.ts'

test('projects from the measured pane including mirror offsets and window scroll', () => {
  const start = { left: 924, top: -42, width: 432, height: 240 }
  const end = { left: 360, top: 110, width: 864, height: 720 }
  assert.deepEqual(paneTransform(start, end), {
    sx: 0.5, sy: 1 / 3, transform: 'translate3d(564px,-152px,0) scale(0.5,0.3333333333333333)',
  })
  assert.equal(paneTransform({ ...start, width: 1 }, end), undefined)
  assert.equal(paneTransform(start, { ...end, height: 0 }), undefined)
})

test('does not animate an undistorted or uninitialized picture', () => {
  for (const aspect of [Infinity, 0, NaN]) assert.deepEqual(containFrames(0.5, 1, aspect), [])
  assert.deepEqual(containFrames(2, 2, 0.7), [])
})

test('preserves picture proportions between keyframes through both directions of extreme zooms', () => {
  for (const [sx, sy] of [[0.08, 0.45], [1, 0.3], [5, 0.6], [1.2, 8], [1.5, 1]]) {
    for (const aspect of [0.4, 1, 2.5]) {
      const frames = containFrames(sx, sy, aspect).map(f => ({
        t: Number(f.offset), scale: String(f.transform).slice(6, -1).split(',').map(Number),
      }))
      assert.equal(frames[0].t, 0)
      assert.equal(frames.at(-1)!.t, 1)
      for (let i = 1; i < frames.length; i++) {
        const a = frames[i - 1], b = frames[i]
        assert.ok(b.t > a.t)
        const t = (a.t + b.t) / 2
        const x = (sx * (1 - t) + t) * (a.scale[0] + b.scale[0]) / 2
        const y = (sy * (1 - t) + t) * (a.scale[1] + b.scale[1]) / 2
        assert.ok(Math.abs(x / y - 1) < 0.005, `${sx}/${sy} t=${t}: ${x / y}`)
      }
    }
  }
})
