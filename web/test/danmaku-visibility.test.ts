import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DANMAKU_PIXEL_THRESHOLDS, shouldShowPaneDanmaku } from '../src/danmaku-visibility.ts'

test('shouldShowPaneDanmaku enforces absolute pixel thresholds per pane role', () => {
  const { single, primary, rail } = DANMAKU_PIXEL_THRESHOLDS

  assert.equal(shouldShowPaneDanmaku(single.minWidth, single.minHeight, 'single'), true)
  assert.equal(shouldShowPaneDanmaku(single.minWidth - 1, single.minHeight, 'single'), false)

  assert.equal(shouldShowPaneDanmaku(primary.minWidth, primary.minHeight, 'primary'), true)
  assert.equal(shouldShowPaneDanmaku(primary.minWidth, primary.minHeight - 1, 'primary'), false)

  assert.equal(shouldShowPaneDanmaku(170, 96, 'grid'), true)
  assert.equal(shouldShowPaneDanmaku(170, 96, 'rail'), false)

  // Typical 5-room single-focus right rail tiles on 1080p (~260-350px wide, ~140-200px tall) stay clean.
  assert.equal(shouldShowPaneDanmaku(340, 190, 'rail'), false)
  assert.equal(shouldShowPaneDanmaku(rail.minWidth - 1, rail.minHeight, 'rail'), false)
  assert.equal(shouldShowPaneDanmaku(rail.minWidth, rail.minHeight, 'rail'), true)
})

test('shouldShowPaneDanmaku handles unmeasured initial layout safely', () => {
  assert.equal(shouldShowPaneDanmaku(0, 0, 'single'), true)
  assert.equal(shouldShowPaneDanmaku(0, 0, 'primary'), true)
  assert.equal(shouldShowPaneDanmaku(0, 0, 'rail'), false)
  assert.equal(shouldShowPaneDanmaku(0, 0, 'grid'), false)
  assert.equal(shouldShowPaneDanmaku(NaN, 96, 'grid'), false)
})
