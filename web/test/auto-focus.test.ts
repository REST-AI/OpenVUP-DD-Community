import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AutoFocusTracker } from '../src/auto-focus.ts'
import { classifyDropCause } from '../src/frame-diagnostics.ts'
import { adjustRowPairWeights, paneRects } from '../src/panes.ts'
import { backdropGradient } from '../src/ambient-color.ts'

test('auto-focus combines speech activity and danmaku bursts while yielding to manual focus', () => {
  const tracker = new AutoFocusTracker()
  const baseTime = 1_000_000
  // Establish calm baseline for both rooms
  tracker.evaluate([
    { roomId: 'r1', voiceActive: false, danmakuCount: 10 },
    { roomId: 'r2', voiceActive: false, danmakuCount: 10 },
  ], 'r1', baseTime)

  // Sudden burst on r2 (speech + danmaku jump) triggers highlight switch
  const hit = tracker.evaluate([
    { roomId: 'r1', voiceActive: false, danmakuCount: 10 },
    { roomId: 'r2', voiceActive: true, danmakuCount: 15 },
  ], 'r1', baseTime + 7_000)
  assert.equal(hit.target, 'r2')
  assert.equal(hit.reason, '语音与弹幕同步升温')

  // Manual interaction suppresses auto-focus transitions during hold window
  tracker.noteManualInteraction(baseTime + 8_000, 14_000)
  const suppressed = tracker.evaluate([
    { roomId: 'r1', voiceActive: true, danmakuCount: 25 },
    { roomId: 'r2', voiceActive: false, danmakuCount: 15 },
  ], 'r2', baseTime + 15_000)
  assert.equal(suppressed.target, undefined)

  // Once hold window expires, a strong spike can switch again
  const resumed = tracker.evaluate([
    { roomId: 'r1', voiceActive: true, danmakuCount: 40 },
    { roomId: 'r2', voiceActive: false, danmakuCount: 15 },
  ], 'r2', baseTime + 25_000)
  assert.equal(resumed.target, 'r1')
})

test('frame diagnostics distinguishes network stalls, media decode drops, and render jank', () => {
  assert.equal(classifyDropCause({ networkStalls: 0, decodeDropped: 0, decodeTotal: 100, renderJankFrames: 0, avgFrameMs: 16.6 }), 'healthy')
  assert.equal(classifyDropCause({ networkStalls: 3, decodeDropped: 0, decodeTotal: 100, renderJankFrames: 0, avgFrameMs: 16.6 }), 'network')
  assert.equal(classifyDropCause({ networkStalls: 0, decodeDropped: 18, decodeTotal: 120, renderJankFrames: 0, avgFrameMs: 16.6 }), 'decode')
  assert.equal(classifyDropCause({ networkStalls: 0, decodeDropped: 0, decodeTotal: 100, renderJankFrames: 6, avgFrameMs: 31 }), 'render')
})

test('local row pair proportion resizing changes only two adjacent panes in the same row', () => {
  const ids = Array.from({ length: 16 }, (_, i) => 'r' + i)
  const weights = adjustRowPairWeights(ids, 16, new Map(), 'r0', 'r1', 0.1)
  const rects = paneRects(16, ids, weights)
  // r0 widened, r1 narrowed by exact same amount
  assert(rects.get('r0')!.width > 0.34 && rects.get('r0')!.width < 0.36)
  assert(rects.get('r1')!.width > 0.14 && rects.get('r1')!.width < 0.16)
  assert.equal(Number((rects.get('r0')!.width + rects.get('r1')!.width).toFixed(4)), 0.5)
  // r2, r3 in the same row and r4..r15 in other rows stay completely untouched (0.25)
  assert.equal(Number(rects.get('r2')!.width.toFixed(4)), 0.25)
  assert.equal(Number(rects.get('r4')!.width.toFixed(4)), 0.25)
  assert.equal(Number(rects.get('r5')!.width.toFixed(4)), 0.25)
})

test('ambient backdrop generates deep dark and luminous light gradients from sampled video color', () => {
  const dark = backdropGradient({ r: 220, g: 95, b: 145 }, false)
  const light = backdropGradient({ r: 220, g: 95, b: 145 }, true)
  const channels = (value: string) => value.match(/\d+/g)!.map(Number)
  const darkTop = channels(dark.top)
  const lightTop = channels(light.top)
  assert.equal(darkTop.length, 3)
  assert(Math.max(...darkTop) <= 100, `expected deep dark backdrop, got ${dark.top}`)
  assert(Math.min(...lightTop) >= 180, `expected luminous pastel light backdrop, got ${light.top}`)
  assert.notEqual(dark.top, light.top)
})
