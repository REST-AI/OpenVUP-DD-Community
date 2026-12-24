import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RoomEmoteCatalog, SuperChat } from '../src/live-danmaku.ts'
import {
  buildActiveSuperChatStack,
  formatRemaining,
  mergeSuperChatTiming,
  resolveSuperChatExpiry,
  superChatTier,
} from '../src/superchat-stack.ts'
import {
  applyReplayEmotePick,
  clearEmoteCache,
  fetchRoomEmotes,
  resolveEmoteForRoom,
  stripReplayDraftForRoomChange,
  updateDraftText,
  type ComposerDraft,
} from '../src/danmaku-send.ts'
import {
  applyAntiDuplicate,
  codePointLength,
  computeWheelDelayMs,
  createSingleFlightSendQueue,
  hasWheelTargetConflict,
  parseComposerFollowMode,
  parseWheelLines,
  pickNextWheelLine,
  resolveComposerTargetRoomId,
} from '../src/danmaku-wheel.ts'

test('superChatTier maps Bilibili price tiers and default durations', () => {
  assert.equal(superChatTier(30).id, 'ice')
  assert.equal(superChatTier(50).id, 'cyan')
  assert.equal(superChatTier(100).id, 'gold')
  assert.equal(superChatTier(500).id, 'amber')
  assert.equal(superChatTier(1000).id, 'coral')
  assert.equal(superChatTier(2000).id, 'crimson')
  assert.equal(superChatTier(2000).defaultDurationSec, 7200)
})

test('buildActiveSuperChatStack filters expired, dismissed, and room-scoped Super Chats with countdown progress', () => {
  const now = 1_700_000_030_000
  const messages: SuperChat[] = [
    { id: 'sc:1', roomId: '1001', occurredAt: now - 10_000, amount: 30, text: '三十元留言', sender: '甲' },
    { id: 'sc:2', roomId: '1002', occurredAt: now - 5_000, amount: 100, text: '百元留言', durationSec: 300, expiresAt: now + 295_000, sender: '乙' },
    { id: 'sc:expired', roomId: '1001', occurredAt: now - 120_000, amount: 30, text: '已过期留言', expiresAt: now - 1_000 },
    { id: 'sc:dismissed', roomId: '1001', occurredAt: now - 2_000, amount: 50, text: '已收起留言' },
    { id: 'sc:1', roomId: '1001', occurredAt: now - 10_000, amount: 30, text: '重复条目' },
  ]

  const all = buildActiveSuperChatStack(messages, new Set(['sc:dismissed']), undefined, now)
  assert.deepEqual(all.map(item => item.message.id), ['sc:2', 'sc:1'])
  assert.equal(all[0].tier.id, 'gold')
  assert.equal(all[1].tier.id, 'ice')
  const progress = all[1].progress
  assert.ok(progress !== undefined && progress > 0.8 && progress < 0.85)

  const roomOnly = buildActiveSuperChatStack(messages, new Set(['sc:dismissed']), '1001', now)
  assert.deepEqual(roomOnly.map(item => item.message.id), ['sc:1'])

  const explicit = resolveSuperChatExpiry(messages[1])
  assert.ok(explicit)
  assert.equal(explicit.durationMs, 300_000)
  assert.equal(explicit.expiresAt, now + 295_000)

  assert.equal(formatRemaining(45_200), '46s')
  assert.equal(formatRemaining(125_000), '2:05')
  assert.equal(formatRemaining(0), '0s')
})

test('Super Chat timing: complete, deadline-only, and unavailable are resolved and rendered distinctly', () => {
  const base = { roomId: '1001', amount: 1000, text: 'sc' }
  // Sample: start 00:00, 2528s elapsed, deadline 3600s -> 17:52 remaining, 29.78% progress.
  const complete: SuperChat = { ...base, id: 'complete', occurredAt: 0, expiresAt: 3_600_000 }
  const [card] = buildActiveSuperChatStack([complete], new Set(), undefined, 2_528_000)
  assert.equal(formatRemaining(card.remainingMs), '17:52')
  assert.equal(card.durationMs, 3_600_000)
  assert.equal(card.progress?.toFixed(4), '0.2978')

  // Real occurredAt + expiresAt win over a stale durationSec / tier default.
  assert.deepEqual(resolveSuperChatExpiry({ ...complete, durationSec: 60 }), { expiresAt: 3_600_000, durationMs: 3_600_000 })

  const deadline: SuperChat = { ...base, id: 'deadline', occurredAt: 5, expiresAt: 3_600_000, durationUnknown: true }
  assert.deepEqual(resolveSuperChatExpiry(deadline), { expiresAt: 3_600_000 })
  const [pinned] = buildActiveSuperChatStack([deadline], new Set(), undefined, 2_528_000)
  assert.equal(pinned.remainingMs, 1_072_000)
  assert.equal(pinned.progress, undefined)
  assert.equal(pinned.durationMs, undefined)

  const unavailable: SuperChat = { ...base, id: 'none', occurredAt: 0, timingUnavailable: true, expiresAt: 9_999_999 }
  assert.equal(resolveSuperChatExpiry(unavailable), undefined)
  assert.deepEqual(buildActiveSuperChatStack([unavailable], new Set(), undefined, 1), [])

  // Legacy data without markers or deadline still derives from durationSec / tier.
  assert.deepEqual(resolveSuperChatExpiry({ ...base, id: 'a', occurredAt: 1000, durationSec: 10 }), { expiresAt: 11_000, durationMs: 10_000 })
  assert.deepEqual(resolveSuperChatExpiry({ ...base, id: 'b', occurredAt: 1000 }), { expiresAt: 3_601_000, durationMs: 3_600_000 })
})

test('mergeSuperChatTiming ranks absolute complete > deadline-only > relative > unavailable and keeps the first body', () => {
  const merge = (current: SuperChat, incoming: SuperChat) => mergeSuperChatTiming(current, incoming, 0)
  const body = { id: 'x', roomId: '1001', amount: 30, text: '第一条', sender: '甲', occurredAt: 100 }
  const first: SuperChat = { ...body, timingUnavailable: true }
  const relative = merge(first, { ...body, text: '改写', sender: '乙', occurredAt: 200 })
  assert.equal(relative.timingUnavailable, undefined)
  assert.equal(relative.occurredAt, 200)
  assert.equal(relative.text, '第一条')
  assert.equal(relative.sender, '甲')

  const deadline = merge(relative, { ...body, occurredAt: 300, expiresAt: 5000, durationUnknown: true })
  assert.equal(deadline.expiresAt, 5000)
  assert.equal(deadline.durationUnknown, true)
  assert.equal(merge(deadline, { ...body, occurredAt: 400, timingUnavailable: true }), deadline)
  assert.equal(merge(deadline, { ...body, occurredAt: 400 }), deadline)
  assert.equal(merge(deadline, { ...body, occurredAt: 300, expiresAt: 5000, durationUnknown: true }), deadline)

  const complete = merge(deadline, { ...body, occurredAt: 100, expiresAt: 4000 })
  assert.deepEqual([complete.occurredAt, complete.expiresAt, complete.durationUnknown], [100, 4000, undefined])
  assert.equal(merge(complete, { ...body, occurredAt: 100, expiresAt: 9000, durationUnknown: true }), complete)
  // Equal-rank trusted correction, including an already-expired deadline, replaces.
  const corrected = merge(complete, { ...body, occurredAt: 100, expiresAt: 150 })
  assert.equal(corrected.expiresAt, 150)
  assert.deepEqual(buildActiveSuperChatStack([corrected], new Set(), undefined, 200), [])
})

test('mergeSuperChatTiming retires on a past authoritative deadline but ignores future lower-confidence ones', () => {
  const now = 10_000
  const complete: SuperChat = { id: 'y', roomId: '1001', amount: 100, text: 't', occurredAt: 5_000, expiresAt: 50_000 }
  assert.equal(mergeSuperChatTiming(complete, { ...complete, expiresAt: 90_000, durationUnknown: true }, now), complete)
  const retired = mergeSuperChatTiming(complete, { ...complete, occurredAt: 20_000, expiresAt: 8_000, durationUnknown: true }, now)
  assert.equal(retired.expiresAt, 8_000)
  assert.equal(retired.durationUnknown, true)
  assert.equal(retired.text, 't')
  assert.equal(resolveSuperChatExpiry(retired)?.durationMs, undefined)
  assert.deepEqual(buildActiveSuperChatStack([retired], new Set(), undefined, now), [])
  assert.equal(mergeSuperChatTiming(retired, { ...complete, timingUnavailable: true, expiresAt: undefined }, now), retired)
  // Controlled now: a future deadline-only replay cannot revive; a future complete one can.
  assert.equal(mergeSuperChatTiming(retired, { ...complete, occurredAt: 20_000, expiresAt: 70_000, durationUnknown: true }, now), retired)
  assert.equal(mergeSuperChatTiming(retired, { id: 'y', roomId: '1001', amount: 100, text: 'x', occurredAt: 5_000, durationSec: 30 }, now), retired)
  assert.equal(mergeSuperChatTiming(retired, complete, now).expiresAt, 50_000)
})

test('resolveEmoteForRoom automatically switches room-exclusive emotes when changing rooms and safely falls back', () => {
  const room1002Catalog: RoomEmoteCatalog = {
    roomId: '1002',
    maxLength: 20,
    source: 'api',
    packs: [
      {
        id: 'room-1002',
        name: '直播间2专属',
        scope: 'room',
        emotes: [
          { token: '[打call]', unique: 'room_1002_call', url: 'https://i0.hdslb.com/bfs/emote/call2.png', dmType: 1, unlocked: true },
          { token: '[秘密]', unique: 'room_1002_locked', url: 'https://i0.hdslb.com/bfs/emote/lock.png', dmType: 1, unlocked: false },
        ],
      },
      {
        id: 'general',
        name: '通用表情',
        scope: 'general',
        emotes: [
          { token: '[赞]', unique: 'general_zan', url: '', dmType: 0, unlocked: true },
        ],
      },
    ],
  }

  // Switching from room 1001's [打call] to room 1002 automatically remaps to room_1002_call
  const remapped = resolveEmoteForRoom(
    {
      text: '[打call]',
      originRoomId: '1001',
      emote: { token: '[打call]', unique: 'room_1001_call', url: 'https://i0.hdslb.com/bfs/emote/call1.png', dmType: 1, unlocked: true },
    },
    '1002',
    room1002Catalog,
  )
  assert.equal(remapped.payload.roomId, '1002')
  assert.equal(remapped.payload.dmType, 1)
  assert.equal(remapped.payload.emoticonUnique, 'room_1002_call')
  assert.equal(remapped.switchedToRoomEmote?.unique, 'room_1002_call')

  // Emote exclusive to room 1001 with no counterpart in room 1002 safely downgrades to plain text
  const fallback = resolveEmoteForRoom(
    {
      text: '[房1专属]',
      originRoomId: '1001',
      emote: { token: '[房1专属]', unique: 'room_1001_only', url: 'https://i0.hdslb.com/bfs/emote/only1.png', dmType: 1, unlocked: true },
    },
    '1002',
    room1002Catalog,
  )
  assert.equal(fallback.payload.dmType, 0)
  assert.equal(fallback.payload.emoticonUnique, undefined)
  assert.equal(fallback.fallbackToText, true)

  // Typing a room sticker token directly auto-promotes to room 1002's exclusive sticker
  const promoted = resolveEmoteForRoom({ text: '[打call]' }, '1002', room1002Catalog)
  assert.equal(promoted.payload.dmType, 1)
  assert.equal(promoted.payload.emoticonUnique, 'room_1002_call')

  // Locked room sticker is never auto-promoted
  const locked = resolveEmoteForRoom({ text: '[秘密]' }, '1002', room1002Catalog)
  assert.equal(locked.payload.dmType, 0)
  assert.equal(locked.payload.emoticonUnique, undefined)
})

test('danmaku wheel helpers enforce safe intervals, cycling modes, and max-length anti-duplicate', () => {
  const lines = parseWheelLines('  第一条 \r\n\n 第二条 \n第三条  ')
  assert.deepEqual(lines, ['第一条', '第二条', '第三条'])

  const first = pickNextWheelLine(lines, 'sequential', 0, -1)!
  assert.equal(first.text, '第一条')
  assert.equal(first.nextCursor, 1)
  const wrapped = pickNextWheelLine(lines, 'sequential', 2, 1)!
  assert.equal(wrapped.text, '第三条')
  assert.equal(wrapped.nextCursor, 0)

  // Random avoids repeating lastIndex
  const rand = pickNextWheelLine(lines, 'random', 0, 0, () => 0)!
  assert.notEqual(rand.pickedIndex, 0)

  // Single stays fixed
  const single = pickNextWheelLine(lines, 'single', 0, 0)!
  assert.equal(single.text, '第一条')
  assert.equal(single.nextCursor, 0)

  // Safe floor >= 3000ms even if base < 3 or jitter pulls downward
  assert.equal(computeWheelDelayMs(1, 5, () => 0), 3000)
  assert.equal(computeWheelDelayMs(10, 2, () => 1), 12000)

  // Anti-duplicate respects maxLength by Unicode code points (never splits surrogate pairs)
  assert.equal(applyAntiDuplicate('打call', 0, 20, true), '打call')
  assert.equal(applyAntiDuplicate('打call', 1, 20, true), '打call♪')
  assert.equal(applyAntiDuplicate('🎉庆祝', 1, 1, true), '🎉')
  const clipped = applyAntiDuplicate('一二三四五六七八九十', 1, 10, true)
  assert.equal(codePointLength(clipped), 10)
  assert.ok(clipped.endsWith('♪'))

  const emojiClipped = applyAntiDuplicate('🎉'.repeat(12), 1, 10, true)
  assert.equal(codePointLength(emojiClipped), 10)
  assert.equal(emojiClipped, '🎉'.repeat(9) + '♪')
})

test('fetchRoomEmotes and resolveEmoteForRoom keep local replay packs separate from unlocked room stickers', async t => {
  clearEmoteCache()
  t.after(() => clearEmoteCache())
  const localAsset = '/api/dd/live/emote-assets/c6f3177115ef915da729d1b25708b696.png'
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    roomId: '1727076670',
    maxLength: 20,
    notice: '仅用于本地预览与回显，非本房已解锁表情包。',
    packs: [{
      id: 'replay-1727076670',
      name: '历史回放表情',
      scope: 'replay',
      emotes: [
        { token: '[表情01]', unique: 'replay_01', url: localAsset, dmType: 1, unlocked: true },
        { token: '[无效]', unique: 'replay_bad', url: 'https://evil.example/a.png', dmType: 1, unlocked: true },
      ],
    }],
  }))

  const catalog = await fetchRoomEmotes('1727076670', undefined, true)
  assert.equal(catalog.notice, '仅用于本地预览与回显，非本房已解锁表情包。')
  const replayPack = catalog.packs.find(pack => pack.scope === 'replay')
  assert.ok(replayPack)
  assert.equal(replayPack.emotes.length, 1)
  assert.equal(replayPack.emotes[0].url, localAsset)
  assert.equal(replayPack.emotes[0].dmType, 0)

  // Replay emotes must never be promoted to Bilibili dmType=1 or fake emoticonUnique
  const resolved = resolveEmoteForRoom({ text: '[表情01]', emote: replayPack.emotes[0], originRoomId: '1727076670' }, '1727076670', catalog)
  assert.equal(resolved.payload.dmType, 0)
  assert.equal(resolved.payload.emoticonUnique, undefined)
  assert.equal(resolved.payload.text, '[表情01]')
})

test('local replay emote draft replaces consistently within a room, strips on room switch without cross-room leak, and preserves manual text even on shared tokens', () => {
  const roomAEmote28 = { token: '[表情28]', unique: 'replay_a_28', url: '/api/dd/live/emote-assets/aaaaaaaaaaaaaaaa.png', dmType: 0 as const, unlocked: true }
  const roomAShared22 = { token: '[表情22]', unique: 'replay_a_22', url: '/api/dd/live/emote-assets/bbbbbbbbbbbbbbbb.png', dmType: 0 as const, unlocked: true }
  const roomBEmote17 = { token: '[表情17]', unique: 'replay_b_17', url: '/api/dd/live/emote-assets/cccccccccccccccc.png', dmType: 0 as const, unlocked: true }
  const roomBShared22 = { token: '[表情22]', unique: 'replay_b_22', url: '/api/dd/live/emote-assets/dddddddddddddddd.png', dmType: 0 as const, unlocked: true }

  // 1. Pick in room A, replace in room A, switch to room B -> old token stripped, picking in room B does not accumulate
  let draft: ComposerDraft = { text: '', replayDraft: null }
  draft = applyReplayEmotePick(draft, '1727076670', roomAEmote28)
  assert.equal(draft.text, '[表情28]')
  draft = applyReplayEmotePick(draft, '1727076670', roomAShared22)
  assert.equal(draft.text, '[表情22]')
  assert.equal(draft.replayDraft?.emote.unique, 'replay_a_22')

  // Switching to room B (even though room B also has a token named [表情22]) must strip room A's picked emote
  draft = stripReplayDraftForRoomChange(draft, '1727071052')
  assert.equal(draft.text, '')
  assert.equal(draft.replayDraft, null)

  draft = applyReplayEmotePick(draft, '1727071052', roomBEmote17)
  assert.equal(draft.text, '[表情17]')
  draft = applyReplayEmotePick(draft, '1727071052', roomBShared22)
  assert.equal(draft.text, '[表情22]')
  assert.equal(draft.replayDraft?.emote.unique, 'replay_b_22')

  // 2. Manual text + picked replay emote: swapping replaces only the picked span; switching rooms strips only the picked span
  let mixed: ComposerDraft = updateDraftText({ text: '', replayDraft: null }, '好听 ')
  mixed = applyReplayEmotePick(mixed, '1727076670', roomAEmote28)
  assert.equal(mixed.text, '好听 [表情28]')
  mixed = updateDraftText(mixed, '非常' + mixed.text)
  mixed = updateDraftText(mixed, mixed.text + '！')
  assert.equal(mixed.text, '非常好听 [表情28]！')
  assert.deepEqual(
    { start: mixed.replayDraft?.start, end: mixed.replayDraft?.end },
    { start: 5, end: 11 },
  )
  mixed = applyReplayEmotePick(mixed, '1727076670', roomAShared22)
  assert.equal(mixed.text, '非常好听 [表情22]！')
  mixed = stripReplayDraftForRoomChange(mixed, '1727071052')
  assert.equal(mixed.text, '非常好听 ！')
  assert.equal(mixed.replayDraft, null)

  // 3. Manually typed text with the exact same token name [表情22] is never deleted on room switch
  let manualSameToken = updateDraftText({ text: '', replayDraft: null }, '[表情22]')
  manualSameToken = stripReplayDraftForRoomChange(manualSameToken, '1727071052')
  assert.equal(manualSameToken.text, '[表情22]')

  // 4. Manually typed [表情22] + clicked [表情22] -> room switch removes ONLY the clicked span
  let manualPlusPick = updateDraftText({ text: '', replayDraft: null }, '[表情22]')
  manualPlusPick = applyReplayEmotePick(manualPlusPick, '1727076670', roomAShared22)
  assert.equal(manualPlusPick.text, '[表情22][表情22]')
  manualPlusPick = stripReplayDraftForRoomChange(manualPlusPick, '1727071052')
  assert.equal(manualPlusPick.text, '[表情22]')
  assert.equal(manualPlusPick.replayDraft, null)

  // 5. Manually editing into the picked token detaches it so user-edited text stays preserved across rooms
  let edited = applyReplayEmotePick({ text: '', replayDraft: null }, '1727076670', roomAEmote28)
  edited = updateDraftText(edited, '[表情28')
  assert.equal(edited.replayDraft, null)
  edited = updateDraftText(edited, '[表情28]')
  edited = stripReplayDraftForRoomChange(edited, '1727071052')
  assert.equal(edited.text, '[表情28]')
})

test('resolveComposerTargetRoomId defaults to clicked room over pinned main and preserves explicit manual target', () => {
  const roomIds = ['1001', '1002', '1003']
  assert.equal(parseComposerFollowMode(null), 'clicked')
  assert.equal(parseComposerFollowMode('main'), 'main')

  // Default ('clicked'): pinned main is 1001, last clicked tile is 1002 -> target 1002.
  assert.deepEqual(
    resolveComposerTargetRoomId({ roomIds, followMode: 'clicked', mainBiliId: '1001', clickedBiliId: '1002' }),
    { autoTargetId: '1002', targetId: '1002' },
  )

  // 'main' mode: prioritizes pinned main 1001 over clicked 1002.
  assert.deepEqual(
    resolveComposerTargetRoomId({ roomIds, followMode: 'main', mainBiliId: '1001', clickedBiliId: '1002' }),
    { autoTargetId: '1001', targetId: '1001' },
  )

  // Explicit fixed-room selection overrides both modes while room remains present.
  assert.deepEqual(
    resolveComposerTargetRoomId({ roomIds, manualTargetId: '1003', followMode: 'clicked', mainBiliId: '1001', clickedBiliId: '1002' }),
    { autoTargetId: '1002', targetId: '1003' },
  )
})

test('createSingleFlightSendQueue serializes sends, prioritizes manual, and enforces pre-dispatch guard', async () => {
  const queue = createSingleFlightSendQueue()
  const order: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })

  const firstController = new AbortController()
  const p1 = queue.enqueue({
    priority: 'wheel',
    signal: firstController.signal,
    run: async () => {
      order.push('wheel-1:start')
      await firstGate
      order.push('wheel-1:end')
      return 'ok-1'
    },
    onCancelled: reason => `cancelled:${reason}`,
  })

  const p2 = queue.enqueue({
    priority: 'wheel',
    beforeDispatch: () => ({ ok: false, reason: 'account-switched' }),
    run: async () => {
      order.push('wheel-2:should-not-run')
      return 'ok-2'
    },
    onCancelled: reason => `cancelled:${reason}`,
  })

  const p3 = queue.enqueue({
    priority: 'manual',
    run: async () => {
      order.push('manual:run')
      return 'ok-manual'
    },
    onCancelled: reason => `cancelled:${reason}`,
  })

  const ac = new AbortController()
  const p4 = queue.enqueue({
    priority: 'wheel',
    signal: ac.signal,
    run: async () => {
      order.push('wheel-4:should-not-run')
      return 'ok-4'
    },
    onCancelled: reason => `cancelled:${reason}`,
  })
  ac.abort()
  firstController.abort()

  assert.equal(await p4, 'cancelled:发送已取消。')
  assert.deepEqual(order, ['wheel-1:start'])
  releaseFirst()
  assert.deepEqual(await Promise.all([p1, p2, p3]), ['ok-1', 'cancelled:account-switched', 'ok-manual'])
  assert.deepEqual(order, ['wheel-1:start', 'wheel-1:end', 'manual:run'])
})

test('createSingleFlightSendQueue settles a rejected dispatch and keeps processing the queue', async () => {
  const queue = createSingleFlightSendQueue()
  const failed = queue.enqueue({
    priority: 'manual',
    run: async () => { throw new Error('transport disconnected') },
    onCancelled: () => 'cancelled',
  })
  const subsequent = queue.enqueue({
    priority: 'wheel',
    run: async () => 'sent',
    onCancelled: () => 'cancelled',
  })
  await assert.rejects(failed, /transport disconnected/)
  assert.equal(await subsequent, 'sent')
})

test('hasWheelTargetConflict prevents follow-focus job from targeting a room with its own running wheel', () => {
  const jobs = [
    { jobRoomId: '1001', followFocus: true },
    { jobRoomId: '1002', followFocus: false },
  ]
  assert.equal(hasWheelTargetConflict(jobs, '1001', '1002', '1002'), true)
  assert.equal(hasWheelTargetConflict(jobs, '1001', '1003', '1003'), false)
  assert.equal(hasWheelTargetConflict(jobs, '1002', '1002', '1001'), false)
})
