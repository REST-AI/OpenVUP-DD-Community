import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyLeverBounds,
  computeStretchTarget,
  findNearestAvailableTierIndex,
  formatScDurationFull,
  formatScTierStop,
  projectLeverIndex,
  resolveScVisualTier,
  rubberBandOffset,
  stepSpring1D,
  stopRatio,
} from '../src/sc-panel-model.ts'

test('stopRatio computes exact centered stop positions for 6-tier and 7-tier (with ¥2) rails', () => {
  assert.ok(Math.abs(stopRatio(0, 6) - 1 / 12) < 1e-6)
  assert.ok(Math.abs(stopRatio(5, 6) - 11 / 12) < 1e-6)
  assert.ok(Math.abs(stopRatio(0, 7) - 1 / 14) < 1e-6)
  assert.ok(Math.abs(stopRatio(3, 7) - 0.5) < 1e-6)
  assert.ok(Math.abs(stopRatio(6, 7) - 13 / 14) < 1e-6)
  assert.equal(stopRatio(0, 0), 0.5)
})

test('rubberBandOffset and applyLeverBounds damp asymmetrically without exceeding limit', () => {
  assert.equal(rubberBandOffset(0), 0)
  const small = rubberBandOffset(0.05)
  const large = rubberBandOffset(5.0)
  assert.ok(small > 0 && small < large && large < 0.055)
  assert.ok(Math.abs(rubberBandOffset(-0.2) + rubberBandOffset(0.2)) < 1e-6)

  const minStop = stopRatio(0, 7)
  const maxStop = stopRatio(6, 7)
  assert.equal(applyLeverBounds(0.5, 7), 0.5)
  const low = applyLeverBounds(-0.5, 7)
  const high = applyLeverBounds(1.5, 7)
  assert.ok(low < minStop && low > minStop - 0.055)
  assert.ok(high > maxStop && high < maxStop + 0.055)
  assert.equal(applyLeverBounds(0.2, 1), 0.5)
})

test('findNearestAvailableTierIndex and projectLeverIndex skip disabled tiers', () => {
  const tiers = [
    { unavailableReason: '需点亮粉丝勋章' }, // ¥2 disabled
    {}, // ¥30
    { unavailableReason: '暂不可用' }, // ¥50 disabled
    {}, // ¥100
    {}, // ¥500
  ]
  assert.equal(findNearestAvailableTierIndex(stopRatio(0, 5), tiers, 1), 1)
  assert.equal(projectLeverIndex(stopRatio(1, 5), 3.0, tiers, 1), 3)
  assert.equal(projectLeverIndex(stopRatio(3, 5), 0, tiers, 1), 3)
  assert.equal(findNearestAvailableTierIndex(0.5, [{ unavailableReason: 'a' }, { unavailableReason: 'b' }], 1), 1)
  assert.equal(findNearestAvailableTierIndex(0.5, [], 0), -1)
})

test('stepSpring1D converges cleanly with velocity handoff', () => {
  let state = { pos: stopRatio(0, 7), vel: 2.2 }
  const target = stopRatio(3, 7)
  for (let i = 0; i < 120; i++) {
    state = stepSpring1D(state, target, 1 / 60, 0.34, 0.15)
  }
  assert.ok(Math.abs(state.pos - target) < 1e-3)
  assert.ok(Math.abs(state.vel) < 0.01)
  assert.deepEqual(stepSpring1D({ pos: 0.2, vel: 1 }, 0.8, 0, 0.34, 0.15), { pos: 0.2, vel: 1 })
})

test('computeStretchTarget caps Liquid Glass stretch at 1.28 during drag and 1 at rest', () => {
  assert.equal(computeStretchTarget(3.0, false), 1)
  assert.equal(computeStretchTarget(0, true), 1)
  assert.ok(Math.abs(computeStretchTarget(1.0, true) - 1.095) < 1e-5)
  assert.equal(computeStretchTarget(-10, true), 1.28)
})

test('formatters and visual tier resolver handle ¥2 through ¥2k and upstream duration strings', () => {
  assert.equal(formatScTierStop({ amount: 2, currencySymbol: '¥' }), '¥2')
  assert.equal(formatScTierStop({ amount: 500, currencySymbol: '¥' }), '¥500')
  assert.equal(formatScTierStop({ amount: 1000, currencySymbol: '¥' }), '¥1k')
  assert.equal(formatScTierStop({ amount: 2000, currencySymbol: '¥' }), '¥2k')

  assert.equal(formatScDurationFull('30s'), '30 秒')
  assert.equal(formatScDurationFull('5m'), '5 分钟')
  assert.equal(formatScDurationFull('2h'), '2 小时')
  assert.equal(formatScDurationFull('77秒'), '77秒')

  assert.equal(resolveScVisualTier(2), 'base')
  assert.equal(resolveScVisualTier(50), 'base')
  assert.equal(resolveScVisualTier(100), 'mid')
  assert.equal(resolveScVisualTier(500), 'mid')
  assert.equal(resolveScVisualTier(1000), 'high')
  assert.equal(resolveScVisualTier(undefined, 'mid'), 'mid')
})
