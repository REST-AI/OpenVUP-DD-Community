import assert from 'node:assert/strict'
import test from 'node:test'
import type { DDEnergyBucket, DDEvent, DDTimelineMarker } from '../src/dd-events.ts'
import {
  buildSmoothWavePaths,
  buildTimelineModel,
  computeAnchorWindowGeometry,
  formatMarkersForClipboard,
  formatRelativeAgo,
} from '../src/studio-timeline-model.ts'

test('resamples 10s buckets across 15m/30m/60m spans and builds preview summaries & needles', () => {
  const now = 1700000900000 // aligned to 10s
  const buckets: DDEnergyBucket[] = [
    { roomId: '9002', bucketStartAt: now - 60_000, danmakuCount: 25, paidAmountRmb: 500, paidCount: 1, peakTier: 'S' },
    { roomId: '9002', bucketStartAt: now - 300_000, danmakuCount: 14, paidAmountRmb: 198, paidCount: 1, peakTier: 'A' },
  ]
  const markers: DDTimelineMarker[] = [
    { id: 'mk1', roomId: '9002', roomSessionId: '9002:s1', occurredAt: now - 300_000, createdAt: now, label: '副歌升key名场面' },
  ]
  const liveEvents: DDEvent[] = [
    {
      seq: 10,
      id: 'sc:1',
      roomId: '9002',
      roomSessionId: '9002:s1',
      occurredAt: now - 58_000,
      kind: 'superchat',
      tier: 'S',
      amountRmb: 500,
      isPaid: true,
      sender: '星野琉璃',
      senderUid: '28491042',
      text: '清唱太稳了！',
    },
  ]

  const model15 = buildTimelineModel({ buckets, markers, liveEvents, spanMinutes: 15, slotCount: 60, now })
  assert.equal(model15.slots.length, 60)
  assert.equal(model15.binMs, 15_000)
  assert.equal(model15.peakPerMin, 100) // 25 danmaku in 15s bin => 100/min
  assert.ok(model15.needles.some(n => n.kind === 'tier-s'))
  assert.ok(model15.needles.some(n => n.kind === 'marker'))

  const scSlot = model15.slots.find(s => s.peakTier === 'S')
  assert.ok(scSlot)
  assert.equal(scSlot.preview?.tag, 'SC ¥500')
  assert.match(scSlot.preview?.text ?? '', /星野琉璃/)

  const mkSlot = model15.slots.find(s => s.marker?.id === 'mk1')
  assert.ok(mkSlot)
  assert.equal(mkSlot.preview?.tag, '锚点')
  assert.equal(mkSlot.preview?.text, '副歌升key名场面')

  const model15Default = buildTimelineModel({ buckets, markers, liveEvents, spanMinutes: 15, now })
  assert.equal(model15Default.slots.length, 45)
  assert.equal(model15Default.binMs, 20_000)

  const model60 = buildTimelineModel({ buckets, markers, liveEvents, spanMinutes: 60, slotCount: 60, now })
  assert.equal(model60.binMs, 60_000)
})

test('generates valid SVG wave stroke/area paths and ±30s anchor window geometry', () => {
  const { strokePath, areaPath } = buildSmoothWavePaths([{ heightPct: 10 }, { heightPct: 80 }, { heightPct: 30 }], 600, 42)
  assert.ok(strokePath.startsWith('M 0.0 '))
  assert.ok(strokePath.includes(' Q '))
  assert.ok(areaPath.endsWith('L 600 42 L 0 42 Z'))

  const start = 1700000000000
  const end = start + 15 * 60_000
  const geo = computeAnchorWindowGeometry({ anchorAt: start + 7.5 * 60_000, firstStart: start, latestEnd: end })
  assert.equal(geo.visible, true)
  assert.ok(geo.leftPct > 40 && geo.leftPct < 50)
  assert.ok(geo.widthPct >= 6)
  assert.ok(Math.abs(geo.playheadPct - 50) < 1)

  const rightEdge = computeAnchorWindowGeometry({ anchorAt: end, firstStart: start, latestEnd: end })
  assert.equal(rightEdge.visible, true)
  assert.ok(rightEdge.leftPct + rightEdge.widthPct <= 100.001)

  const hidden = computeAnchorWindowGeometry({ anchorAt: undefined, firstStart: start, latestEnd: end })
  assert.equal(hidden.visible, false)
})

test('a blind prize can lead the timeline preview while the heatmap contains only settled yuan', () => {
  const now = 1700000900000
  const sc: DDEvent = {
    seq: 1, id: 'sc', roomId: '9002', roomSessionId: 'session', occurredAt: now - 3200,
    kind: 'superchat', tier: 'S', amountRmb: 1500, isPaid: true, text: '高额留言',
  }
  const prize: DDEvent = {
    ...sc, seq: 2, id: 'prize', kind: 'gift', giftFaceValueRmb: 2233, amountRmb: 0,
    giftPaymentUnknown: true, isPaid: false, text: '送出 星舰 ×1',
  }
  const buckets: DDEnergyBucket[] = [
    { roomId: '9002', bucketStartAt: now - 10_000, danmakuCount: 0, paidAmountRmb: 1500, paidCount: 1, peakTier: 'S' },
  ]
  const model = buildTimelineModel({ buckets, markers: [], liveEvents: [sc, prize], spanMinutes: 15, now })
  const slot = model.slots.find(s => s.peakTier === 'S')
  assert.equal(slot?.paidRmb, 1500)
  assert.match(slot?.preview?.tag ?? '', /面值 ¥2,233 · 计入\s*未知/)
  assert.equal(slot?.preview?.text, prize.text)
})

test('formats relative scrub offsets and sorted clipboard marker timelines', () => {
  const now = 1700000900000
  assert.equal(formatRelativeAgo(now - 3000, now), 'LIVE')
  assert.equal(formatRelativeAgo(now - 45_000, now), '-45s')
  assert.equal(formatRelativeAgo(now - 125_000, now), '-2m 05s')

  const exported = formatMarkersForClipboard([
    { id: '2', roomId: '9002', roomSessionId: 's1', occurredAt: now - 60_000, createdAt: now, label: '第二段' },
    { id: '1', roomId: '9002', roomSessionId: 's1', occurredAt: now - 180_000, createdAt: now, label: '第一段' },
  ])
  const lines = exported.split('\n')
  assert.equal(lines.length, 2)
  assert.match(lines[0]!, /第一段$/)
  assert.match(lines[1]!, /第二段$/)
})
