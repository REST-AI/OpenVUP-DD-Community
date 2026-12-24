import assert from 'node:assert/strict'
import test from 'node:test'
import {
  alignRangeToSource,
  buildRangePreset,
  clampClipRange,
  defaultClipTitle,
  formatDurationSec,
  matchClipShortcut,
  resolveExportSources,
  sanitizeClipFilename,
  snapTimestamp,
  upsertFocusCue,
  type DvrSourceSession,
  type FocusCue,
} from '../src/studio-clipper-model.ts'

const BASE_MS = 1_797_080_000_000

const sourceA: DvrSourceSession = {
  sourceId: 'room-1',
  roomId: '21452505',
  name: '星瞳_Official',
  sourceType: 'bilibili',
  sessionId: 'sess-a',
  bufferStartMs: BASE_MS - 30 * 60_000,
  liveEdgeMs: BASE_MS,
  playableUrl: '/api/dd/dvr/stream/room-1/index.m3u8',
  canRemux: true,
  qualityLabel: '1080p60 原画',
  hasAudio: true,
}

test('multi-camera exports reject missing angles instead of silently substituting a different room', () => {
  const second = { ...sourceA, sourceId: 'room-2', sessionId: 'sess-b' }
  const third = { ...sourceA, sourceId: 'room-3', sessionId: 'sess-c' }
  const selection = {
    primarySourceId: sourceA.sourceId,
    compareSourceId: second.sourceId,
    selectedSourceIds: [sourceA.sourceId, second.sourceId],
  }
  for (const exportMode of ['side-by-side', 'sync-multi-files'] as const) {
    const request = { ...selection, exportMode }
    assert.equal(resolveExportSources(request, [sourceA, third]), undefined)
    assert.deepEqual(resolveExportSources(request, [third, second, sourceA]), [
      { sourceId: 'room-1', sessionId: 'sess-a', role: 'primary' },
      { sourceId: 'room-2', sessionId: 'sess-b', role: 'angle' },
    ])
  }
})

test('clampClipRange enforces buffer bounds, min 1s, and max 30m duration', () => {
  const start = BASE_MS - 40 * 60_000
  const end = BASE_MS

  // Out-of-bounds clamp
  const clamped = clampClipRange(start - 10_000, end + 5_000, start, end)
  assert.equal(clamped.outMs, end)
  assert.equal(clamped.outMs - clamped.inMs, 30 * 60_000)

  // Inverted or too-short range expands to at least 1s inside bounds
  const minRange = clampClipRange(end - 200, end - 500, start, end)
  assert.ok(minRange.outMs - minRange.inMs >= 1_000)
  assert.ok(minRange.inMs >= start && minRange.outMs <= end)
})

test('buildRangePreset computes last30, last60, and around15 clamped to buffer', () => {
  const start = BASE_MS - 45_000
  const end = BASE_MS

  const last30 = buildRangePreset('last30', end, start, end)
  assert.equal(last30.inMs, end - 30_000)
  assert.equal(last30.outMs, end)

  // Buffer is only 45s long, so last60 clamps to full 45s
  const last60 = buildRangePreset('last60', end, start, end)
  assert.equal(last60.inMs, start)
  assert.equal(last60.outMs, end)

  // around15 near live edge clamps outMs to liveEdgeMs
  const aroundNearLive = buildRangePreset('around15', end - 5_000, start, end)
  assert.equal(aroundNearLive.inMs, end - 20_000)
  assert.equal(aroundNearLive.outMs, end)
})

test('snapTimestamp snaps to nearest point within threshold and respects bypass', () => {
  const points = [BASE_MS - 20_000, BASE_MS - 10_000, BASE_MS - 5_000]
  assert.equal(snapTimestamp(BASE_MS - 10_400, points, 800), BASE_MS - 10_000)
  assert.equal(snapTimestamp(BASE_MS - 12_000, points, 800), BASE_MS - 12_000)
  assert.equal(snapTimestamp(BASE_MS - 10_400, points, 0), BASE_MS - 10_400)
})

test('alignRangeToSource handles full, partial, and out-of-range wall-clock intersections', () => {
  const fullTarget: DvrSourceSession = {
    ...sourceA,
    sourceId: 'room-2',
    name: '阿梓',
    bufferStartMs: BASE_MS - 20 * 60_000,
    liveEdgeMs: BASE_MS,
  }
  const full = alignRangeToSource(
    { inMs: BASE_MS - 60_000, outMs: BASE_MS - 20_000, playheadMs: BASE_MS - 40_000 },
    fullTarget,
  )
  assert.equal(full.coverage, 'full')
  assert.equal(full.inMs, BASE_MS - 60_000)
  assert.equal(full.outMs, BASE_MS - 20_000)
  assert.equal(full.playheadMs, BASE_MS - 40_000)

  const partialTarget: DvrSourceSession = {
    ...sourceA,
    sourceId: 'room-3',
    name: '七海',
    bufferStartMs: BASE_MS - 45_000,
    liveEdgeMs: BASE_MS,
  }
  const partial = alignRangeToSource(
    { inMs: BASE_MS - 60_000, outMs: BASE_MS - 20_000, playheadMs: BASE_MS - 50_000 },
    partialTarget,
  )
  assert.equal(partial.coverage, 'partial')
  assert.equal(partial.inMs, BASE_MS - 45_000)
  assert.equal(partial.outMs, BASE_MS - 20_000)
  assert.equal(partial.playheadMs, BASE_MS - 45_000)

  const missTarget: DvrSourceSession = {
    ...sourceA,
    sourceId: 'room-4',
    name: '导播 HLS',
    bufferStartMs: BASE_MS - 10_000,
    liveEdgeMs: BASE_MS,
  }
  const miss = alignRangeToSource(
    { inMs: BASE_MS - 90_000, outMs: BASE_MS - 50_000, playheadMs: BASE_MS - 70_000 },
    missTarget,
  )
  assert.equal(miss.coverage, 'out-of-range')
  assert.ok(miss.inMs >= missTarget.bufferStartMs && miss.outMs <= missTarget.liveEdgeMs)
})

test('upsertFocusCue deduplicates peak cues within 45s per source while preserving manual captures', () => {
  const peak1: FocusCue = {
    id: 'peak-1',
    sourceId: 'room-1',
    roomId: '21452505',
    sourceName: '星瞳',
    sourceType: 'bilibili',
    origin: 'peak',
    anchorMs: BASE_MS - 60_000,
    defaultInMs: BASE_MS - 75_000,
    defaultOutMs: BASE_MS - 45_000,
    title: '波峰 150/分',
    status: 'pending',
    createdAt: BASE_MS - 60_000,
  }
  const peak2: FocusCue = {
    ...peak1,
    id: 'peak-2',
    anchorMs: BASE_MS - 35_000, // within 45s window
    title: '波峰 190/分',
    createdAt: BASE_MS - 35_000,
  }
  const capture1: FocusCue = {
    ...peak1,
    id: 'cap-1',
    origin: 'capture',
    anchorMs: BASE_MS - 30_000,
    title: '星瞳_抓拍',
    createdAt: BASE_MS - 30_000,
  }

  let list = upsertFocusCue([], peak1)
  list = upsertFocusCue(list, peak2)
  assert.equal(list.length, 1)
  assert.equal(list[0]!.id, 'peak-2') // replaced with fresher peak

  list = upsertFocusCue(list, capture1)
  assert.equal(list.length, 2)
  assert.equal(list[0]!.origin, 'capture')
})

test('sanitizeClipFilename strips illegal path chars and defaultClipTitle formats cleanly', () => {
  assert.equal(sanitizeClipFilename('星瞳/安可:破音*?"<>|', 'fallback'), '星瞳_安可_破音')
  assert.equal(sanitizeClipFilename('   ...  ', 'clip_default'), 'clip_default')
  const title = defaultClipTitle('星瞳_Official', BASE_MS, '安可高音破音')
  assert.ok(title.includes('星瞳_Official'))
  assert.ok(title.includes('安可高音破音'))
  assert.equal(formatDurationSec(34_250), '34.3s')
  assert.equal(formatDurationSec(75_000), '01:15')
})

test('matchClipShortcut resolves zero-conflict Wall, Studio Watch, and Studio Clip keys', () => {
  // Wall mode: C blind-captures; I/O/Space/R/E/1-9 do not hijack Wall
  assert.equal(
    matchClipShortcut({ key: 'c' }, { apple: true, inEditable: false, modalOpen: false, studioActive: false, clipActive: false }),
    'wall-blind-capture',
  )
  assert.equal(
    matchClipShortcut({ key: 'i' }, { apple: true, inEditable: false, modalOpen: false, studioActive: false, clipActive: false }),
    null,
  )
  assert.equal(
    matchClipShortcut({ key: 'e' }, { apple: true, inEditable: false, modalOpen: false, studioActive: false, clipActive: false }),
    null,
  )

  // Studio Watch mode: C toggles clip, I/O enter clip & mark
  assert.equal(
    matchClipShortcut({ key: 'c' }, { apple: true, inEditable: false, modalOpen: false, studioActive: true, clipActive: false }),
    'toggle-clip-mode',
  )
  assert.equal(
    matchClipShortcut({ key: 'i' }, { apple: true, inEditable: false, modalOpen: false, studioActive: true, clipActive: false }),
    'mark-in',
  )
  assert.equal(
    matchClipShortcut({ key: 'o' }, { apple: true, inEditable: false, modalOpen: false, studioActive: true, clipActive: false }),
    'mark-out',
  )
  // Space does not hijack Watch mode
  assert.equal(
    matchClipShortcut({ key: ' ' }, { apple: true, inEditable: false, modalOpen: false, studioActive: true, clipActive: false }),
    null,
  )

  // Studio Clip mode: full transport, angle digits, export (never Ctrl+E)
  const clipOpts = { apple: true, inEditable: false, modalOpen: false, studioActive: true, clipActive: true }
  assert.equal(matchClipShortcut({ key: ' ' }, clipOpts), 'toggle-play')
  assert.equal(matchClipShortcut({ key: 'r' }, clipOpts), 'toggle-loop')
  assert.equal(matchClipShortcut({ key: 'ArrowLeft' }, clipOpts), 'step-back-1s')
  assert.equal(matchClipShortcut({ key: 'ArrowRight', shiftKey: true }, clipOpts), 'step-forward-5s')
  assert.equal(matchClipShortcut({ key: ',' }, clipOpts), 'nudge-back-frame')
  assert.equal(matchClipShortcut({ key: '.' }, clipOpts), 'nudge-forward-frame')
  assert.equal(matchClipShortcut({ key: '2' }, clipOpts), 'angle-2')
  assert.equal(matchClipShortcut({ key: 'e' }, clipOpts), 'export-clip')
  assert.equal(matchClipShortcut({ key: 'Enter', metaKey: true }, clipOpts), 'export-clip')
  assert.equal(matchClipShortcut({ key: 'e', ctrlKey: true }, { ...clipOpts, apple: false }), null)
  assert.equal(matchClipShortcut({ key: 'Enter', ctrlKey: true }, { ...clipOpts, apple: false }), 'export-clip')

  // Editable / modal exemption (except Cmd+Enter / Ctrl+Enter export if desired? No, keep editable exempt except explicit button)
  assert.equal(matchClipShortcut({ key: 'c' }, { ...clipOpts, inEditable: true }), null)
  assert.equal(matchClipShortcut({ key: 'e' }, { ...clipOpts, modalOpen: true }), null)
})

test('a late accepted response cannot overwrite an earlier terminal SSE event', async () => {
  const { mergeClipJob } = await import('../src/studio-clipper-model.ts')
  const queued = { jobId: 'a', status: 'queued', progress: 0, title: '片段', container: 'mp4', mode: 'single',
    durationMs: 3000, createdAt: 1, outputs: [], cueId: 'mark' } as const
  for (const status of ['failed', 'cancelled', 'completed'] as const) {
    const done = { ...queued, status, cueId: undefined, outputs: [] }
    const merged = mergeClipJob(done, { ...queued, outputs: [] })
    assert.equal(merged.status, status)
    assert.equal(merged.cueId, 'mark')
  }
})
