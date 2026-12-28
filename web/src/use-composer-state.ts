import { createEffect, createMemo, createSignal, createUniqueId, untrack } from 'solid-js'
import type { ReceiptKind } from './ComposerFlight.tsx'
import type { RoomEmoteCatalog, RoomEmoteItem } from './live-danmaku.ts'
import {
  DANMAKU_TEXT_TRANSPORT_MAX_LENGTH,
  desktopReadOnlySendError,
  fetchDesktopDanmakuTextLimit,
  fetchRoomEmotes,
  hasTrackedReplaySpan,
  resolveEmoteForRoom,
  stripReplayDraftForRoomChange,
  type ComposerDraft,
  type DesktopDanmakuTextLimit,
} from './danmaku-send.ts'
import {
  codePointLength,
  defaultWheelPresets,
  defaultWheelRoomConfig,
  normalizeWheelRoomConfig,
  parseWheelLines,
  resolveComposerTargetRoomId,
  type WheelRoomConfig,
} from './danmaku-wheel.ts'
import type { PanelTab, WheelJobView, WheelJobRuntime, ComposerProps } from './composer-types.ts'

const wheelStorageKey = 'openvup-dd:wheel-script'
const wheelRoomsStorageKey = 'openvup-dd:wheel-rooms'
const STATUS_DISMISS_MS = 3000

function initialWheelRaw() {
  try { return localStorage.getItem(wheelStorageKey) ?? defaultWheelPresets[0].lines.join('\n') }
  catch { return defaultWheelPresets[0].lines.join('\n') }
}

function initialWheelConfigs(fallbackRaw: string): Record<string, WheelRoomConfig> {
  try {
    const raw = localStorage.getItem(wheelRoomsStorageKey)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, Partial<WheelRoomConfig>>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const next: Record<string, WheelRoomConfig> = {}
    for (const [roomId, cfg] of Object.entries(parsed)) {
      if (roomId) next[roomId] = normalizeWheelRoomConfig(cfg, fallbackRaw)
    }
    return next
  } catch {
    return {}
  }
}

export function useComposerState(props: ComposerProps) {
  // undefined follows the wall. null keeps an orphaned draft blocked even if its room rejoins.
  const [manualTargetId, setManualTargetId] = createSignal<string | undefined | null>(undefined)
  const [draft, setDraft] = createSignal<ComposerDraft>({ text: '', replayDraft: null })
  const text = () => draft().text
  const [libraryDraftRoom, setLibraryDraftRoom] = createSignal<string | undefined>(undefined)
  const [selectedEmote, setSelectedEmote] = createSignal<{ emote: RoomEmoteItem; originRoomId: string } | null>(null)
  const [tab, setTab] = createSignal<PanelTab>('none')
  const [loadedCatalog, setCatalog] = createSignal<RoomEmoteCatalog | undefined>(undefined)
  const [emotesLoading, setEmotesLoading] = createSignal(false)
  const [emoteRefreshTick, setEmoteRefreshTick] = createSignal(0)
  const [sending, setSending] = createSignal(false)
  const [status, setStatus] = createSignal<{ tone: 'info' | 'ok' | 'error'; text: string; unconfirmed?: boolean; kind?: ReceiptKind } | null>(null)

  const fallbackWheelRaw = initialWheelRaw()
  const [wheelConfigs, setWheelConfigs] = createSignal<Record<string, WheelRoomConfig>>(
    initialWheelConfigs(fallbackWheelRaw),
  )
  const [wheelJobs, setWheelJobs] = createSignal<Record<string, WheelJobView>>({})
  const [nowTick, setNowTick] = createSignal(Date.now())

  const wheelRuntimes = new Map<string, WheelJobRuntime>()
  const composerLifetime = new AbortController()
  const antiDupId = createUniqueId()
  const followFocusId = createUniqueId()

  const desktopSendGate = createMemo<
    | { state: 'web' }
    | { state: 'ready' }
    | { state: 'unsupported' | 'pending' | 'signed-out' | 'needs-grant'; reason: string }
  >(() => {
    if (!props.desktopMode) return { state: 'web' }
    if (!props.desktopSendSupported) return { state: 'unsupported', reason: desktopReadOnlySendError }
    const account = props.desktopAccountStatus ?? null
    if (!account || account.phase === 'checking') {
      return { state: 'pending', reason: '正在检查本机 B 站账号状态，请稍候。' }
    }
    if (account.phase === 'authorizing') {
      return { state: 'pending', reason: '请在弹出的窗口完成本机 B 站登录，就绪并开启发送授权后即可发送弹幕。' }
    }
    if (account.phase === 'revoking') {
      return { state: 'pending', reason: '正在撤销本机 B 站授权，当前不可发送弹幕。' }
    }
    if (account.phase === 'expired') {
      return { state: 'signed-out', reason: '本机 B 站登录已过期，请在顶部工具栏重新登录后再发送弹幕。' }
    }
    if (account.phase === 'error') {
      return { state: 'signed-out', reason: '本机 B 站账号状态异常，请在顶部工具栏重试或重新登录后再发送弹幕。' }
    }
    if (account.phase !== 'ready' || !account.account) {
      return { state: 'signed-out', reason: '请先在顶部工具栏完成本机 B 站登录，并开启发送授权后再发送弹幕。' }
    }
    if (!account.sendAuthorized) {
      return { state: 'needs-grant', reason: '尚未开启弹幕发送授权：请在顶部本机 B 站账号菜单中点击「开启发弹幕授权」后发送。' }
    }
    return { state: 'ready' }
  })
  const desktopCanManualSend = createMemo(() => desktopSendGate().state === 'ready')
  const canManualSend = createMemo(() => !props.desktopMode || desktopCanManualSend())
  const desktopBlockReason = createMemo(() => {
    const gate = desktopSendGate()
    return gate.state === 'web' || gate.state === 'ready' ? undefined : gate.reason
  })

  createEffect(
    () => desktopSendGate().state,
    nextState => {
      setStatus(previous => {
        if (!previous) return previous
        if (nextState === 'ready' && previous.tone === 'info') return null
        if (nextState !== 'ready' && nextState !== 'web' && previous.tone === 'ok') return null
        return previous
      })
    },
  )

  createEffect(
    () => status(),
    current => {
      if (!current || current.unconfirmed) return
      const timer = window.setTimeout(() => {
        setStatus(previous => (previous === current ? null : previous))
      }, STATUS_DISMISS_MS)
      return () => window.clearTimeout(timer)
    },
  )

  const targetResolution = createMemo(() => resolveComposerTargetRoomId({
    roomIds: props.rooms.map(room => room.biliId),
    manualTargetId: manualTargetId() ?? undefined,
    followMode: props.followMode,
    clickedBiliId: props.clickedBiliId,
    mainBiliId: props.activeBiliId,
  }))
  const autoTargetBiliId = createMemo(() => targetResolution().autoTargetId)
  // A disappearing pinned room must not redirect a pending draft to the fallback.
  const missingTarget = createMemo(() => manualTargetId() !== undefined && manualTargetId() !== targetResolution().targetId)
  const targetBiliId = createMemo(() => missingTarget() ? undefined : targetResolution().targetId)
  const targetRoom = createMemo(() => props.rooms.find(room => room.biliId === targetBiliId()))

  createEffect(
    () => targetBiliId(),
    nextBiliId => {
      setDraft(previous => stripReplayDraftForRoomChange(previous, nextBiliId))
      setSelectedEmote(previous => {
        if (!previous || previous.originRoomId === nextBiliId) return previous
        return previous.emote.dmType === 1 ? previous : null
      })
    },
  )

  createEffect(
    () => ({ draftRoom: libraryDraftRoom(), biliId: targetBiliId() }),
    ({ draftRoom, biliId }) => {
      if (draftRoom && draftRoom !== biliId) {
        setDraft({ text: '', replayDraft: null })
        setSelectedEmote(null)
        setLibraryDraftRoom(undefined)
      }
    },
  )

  const catalog = createMemo(() => {
    const loaded = loadedCatalog()
    return loaded?.roomId === targetBiliId() ? loaded : undefined
  })
  const focusId = createMemo(() =>
    props.rooms.find(room => room.biliId === autoTargetBiliId())?.biliId ?? targetBiliId(),
  )

  createEffect(
    () => ({ missing: missingTarget(), hasDraft: Boolean(text().trim()) }),
    ({ missing, hasDraft }) => {
      if (!missing) return
      // A separate in-progress purchase may still have a valid recipient.
      setTab(current => current === 'gift' || current === 'superchat' ? current : 'none')
      setManualTargetId(hasDraft ? null : undefined)
    },
  )

  createEffect(
    () => ({
      biliId: targetBiliId(),
      roomName: targetRoom()?.name,
      refreshTick: emoteRefreshTick(),
      desktopRev: props.desktopEmoteRevision ?? 0,
    }),
    ({ biliId, roomName, refreshTick, desktopRev }) => {
      if (!biliId) {
        setCatalog(undefined)
        return
      }
      const controller = new AbortController()
      setEmotesLoading(true)
      void fetchRoomEmotes(biliId, controller.signal, refreshTick > 0 || desktopRev > 0).then(next => {
        if (controller.signal.aborted) return
        setCatalog(next)
        setEmotesLoading(false)
        setSelectedEmote(previous => {
          if (!previous || previous.originRoomId === biliId) return previous
          const resolved = resolveEmoteForRoom(
            { text: previous.emote.token, emote: previous.emote, originRoomId: previous.originRoomId },
            biliId,
            next,
          )
          if (resolved.switchedToRoomEmote) {
            setStatus({ tone: 'info', text: `已自动切换为「${roomName}」专属表情 ${resolved.switchedToRoomEmote.token}` })
            return { emote: resolved.switchedToRoomEmote, originRoomId: biliId }
          }
          return null
        })
      }).catch(() => {
        if (!controller.signal.aborted) setEmotesLoading(false)
      })
      return () => controller.abort()
    },
  )

  function getWheelConfig(roomId: string | undefined): WheelRoomConfig {
    const fallback = fallbackWheelRaw
    if (!roomId) return defaultWheelRoomConfig(fallback)
    return wheelConfigs()[roomId] ?? defaultWheelRoomConfig(fallback)
  }

  function updateWheelConfig(roomId: string | undefined, patch: Partial<WheelRoomConfig>) {
    if (!roomId) return
    const fallback = fallbackWheelRaw
    const nextConfig = normalizeWheelRoomConfig({ ...untrack(() => getWheelConfig(roomId)), ...patch }, fallback)
    setWheelConfigs(previous => {
      const updated = { ...previous, [roomId]: nextConfig }
      try { localStorage.setItem(wheelRoomsStorageKey, JSON.stringify(updated)) } catch { /* ignore */ }
      return updated
    })
    if (patch.raw !== undefined) {
      const runtime = wheelRuntimes.get(roomId)
      if (runtime) {
        runtime.picked = null
      }
    }
  }

  const currentWheelConfig = createMemo(() => getWheelConfig(targetBiliId()))
  const wheelRaw = createMemo(() => currentWheelConfig().raw)
  const wheelMode = createMemo(() => currentWheelConfig().mode)
  const wheelInterval = createMemo(() => currentWheelConfig().interval)
  const wheelJitter = createMemo(() => currentWheelConfig().jitter)
  const wheelMaxCount = createMemo(() => currentWheelConfig().maxCount)
  const wheelAntiDup = createMemo(() => currentWheelConfig().antiDup)
  const wheelFollowFocus = createMemo(() => currentWheelConfig().followFocus)
  const wheelLines = createMemo(() => parseWheelLines(wheelRaw()))

  const runningWheelJobs = createMemo(() => Object.values(wheelJobs()).filter(job => job.running))
  const hasRunningWheel = createMemo(() => runningWheelJobs().length > 0)
  const totalWheelSentCount = createMemo(() => runningWheelJobs().reduce((sum, job) => sum + job.sentCount, 0))
  const currentWheelJob = createMemo(() => {
    const biliId = targetBiliId()
    return biliId ? wheelJobs()[biliId] : undefined
  })
  const currentWheelRunning = createMemo(() => Boolean(currentWheelJob()?.running))

  createEffect(
    () => ({ running: hasRunningWheel(), onChange: props.onWheelRunningChange }),
    ({ running, onChange }) => {
      onChange?.(running)
    },
  )
  const activeDesktopAccountUid = createMemo(() => {
    if (!props.desktopMode) return undefined
    const account = props.desktopAccountStatus
    return account?.phase === 'ready' ? account.account?.uid : undefined
  })
  const [loadedTextLimit, setLoadedTextLimit] = createSignal<DesktopDanmakuTextLimit | undefined>(undefined)

  createEffect(
    () => ({
      open: props.open,
      biliId: targetBiliId(),
      uid: activeDesktopAccountUid(),
      sessionRevision: props.desktopEmoteRevision,
    }),
    ({ open, biliId, uid }) => {
      if (!biliId || !uid) {
        setLoadedTextLimit(undefined)
        return
      }
      if (!open) return
      setLoadedTextLimit(undefined)
      const controller = new AbortController()
      void fetchDesktopDanmakuTextLimit(biliId, uid, controller.signal).then(next => {
        if (controller.signal.aborted) return
        if (next && next.roomId === untrack(targetBiliId) && next.uid === untrack(activeDesktopAccountUid)) {
          setLoadedTextLimit(next)
        }
      })
      return () => controller.abort()
    },
  )

  function textLimitForRoom(roomId: string | undefined): number | undefined {
    const loaded = loadedTextLimit()
    return loaded && loaded.roomId === roomId && loaded.uid === activeDesktopAccountUid()
      ? loaded.maxLength
      : undefined
  }

  const authoritativeTextLimit = createMemo(() => textLimitForRoom(targetBiliId()))
  const effectiveTextMaxLength = createMemo(() => authoritativeTextLimit() ?? DANMAKU_TEXT_TRANSPORT_MAX_LENGTH)
  const stickerDraft = createMemo(() => {
    const sel = selectedEmote()
    return Boolean(sel && sel.originRoomId === targetBiliId() && sel.emote.dmType === 1 && sel.emote.token === text().trim())
  })
  const draftTooLong = createMemo(() => !stickerDraft() && codePointLength(text().trim()) > effectiveTextMaxLength())
  const roomPacks = createMemo(() => catalog()?.packs.filter(p => p.scope === 'room' || p.scope === 'upower') ?? [])
  const replayPacks = createMemo(() => catalog()?.packs.filter(p => p.scope === 'replay') ?? [])
  const generalPacks = createMemo(() => catalog()?.packs.filter(p => p.scope === 'general') ?? [])
  const hasVisualEmotes = createMemo(() => roomPacks().length > 0 || replayPacks().length > 0)
  const activeReplayDraft = createMemo(() => {
    const replay = draft().replayDraft
    return replay && replay.roomId === targetBiliId() && hasTrackedReplaySpan(text(), replay) ? replay : null
  })
  const draftPreviewEmote = createMemo(() => {
    const replay = activeReplayDraft()
    if (replay) return replay.emote
    const sel = selectedEmote()
    return sel && sel.originRoomId === targetBiliId() && sel.emote.url && text().includes(sel.emote.token)
      ? sel.emote
      : undefined
  })

  function desktopExpectedAccountUid(capturedUid: string | undefined): string | undefined {
    if (!props.desktopMode || !props.desktopPickerSupported || !capturedUid) return undefined
    return capturedUid
  }

  return {
    manualTargetId, setManualTargetId, missingTarget, draft, setDraft, text, libraryDraftRoom, setLibraryDraftRoom, selectedEmote,
    setSelectedEmote, tab, setTab, emotesLoading, setEmoteRefreshTick, sending, setSending, status,
    setStatus, wheelJobs, setWheelJobs, nowTick, setNowTick, wheelRuntimes, composerLifetime,
    antiDupId, followFocusId, canManualSend, desktopBlockReason, autoTargetBiliId, targetBiliId,
    targetRoom, catalog, focusId, getWheelConfig, updateWheelConfig, wheelRaw, wheelMode,
    wheelInterval, wheelJitter, wheelMaxCount, wheelAntiDup, wheelFollowFocus, wheelLines,
    runningWheelJobs, hasRunningWheel, totalWheelSentCount, currentWheelJob, currentWheelRunning,
    activeDesktopAccountUid, textLimitForRoom, authoritativeTextLimit, effectiveTextMaxLength,
    stickerDraft, draftTooLong, roomPacks, replayPacks, generalPacks, hasVisualEmotes,
    activeReplayDraft, draftPreviewEmote, desktopExpectedAccountUid,
  }
}

export type ComposerState = ReturnType<typeof useComposerState>
