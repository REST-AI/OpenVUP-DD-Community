import { createPanelContent, createPanelPresence } from './panel-presence.ts'
import { receiptKind, ReceiptIcon } from './ComposerFlight.tsx'
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, untrack } from 'solid-js'
import { Gift, Repeat, Send, Smile, Square, SuperChatIcon, X } from './icons.tsx'
import { Toggle, ToggleGroup } from '@ui-sdk/solid/toggle'
import type { RoomEmoteItem, SendDanmakuResult } from './live-danmaku.ts'
import {
  applyReplayEmotePick,
  DANMAKU_TEXT_TRANSPORT_MAX_LENGTH,
  resolveEmoteForRoom,
  sendDanmaku,
  updateDraftText,
} from './danmaku-send.ts'
import { codePointLength } from './danmaku-wheel.ts'
import { ComposerRoomPicker } from './ComposerRoomPicker.tsx'
import { EmoteMiniPopover } from './EmoteMiniPopover.tsx'
import { WheelDeckPopover } from './WheelDeckPopover.tsx'
import { SupportLibrary } from './SupportLibrary.tsx'
import { GiftDockPopover } from './GiftDockPopover.tsx'
import { SuperChatComposerPopover } from './SuperChatComposerPopover.tsx'
import { resolveCommerceAccount } from './commerce-client.ts'
import {
  type PanelTab,
  unknownSendFailure,
  type WheelJobView,
  type ComposerProps,
} from './composer-types.ts'
import { useComposerState } from './use-composer-state.ts'
import { useWheelJobs } from './use-wheel-jobs.ts'

export type { ComposerRoom } from './composer-types.ts'

export function DanmakuComposer(props: ComposerProps) {
  const state = useComposerState(props)
  const {
    manualTargetId, setManualTargetId, missingTarget, draft, setDraft, text, libraryDraftRoom, setLibraryDraftRoom, selectedEmote,
    setSelectedEmote, tab, setTab, emotesLoading, setEmoteRefreshTick, sending, setSending, status,
    setStatus, wheelJobs, setWheelJobs, nowTick, composerLifetime, antiDupId, followFocusId, canManualSend,
    desktopBlockReason, autoTargetBiliId, targetBiliId, targetRoom, catalog, focusId,
    updateWheelConfig, wheelRaw, wheelMode, wheelInterval, wheelJitter, wheelMaxCount,
    wheelAntiDup, wheelFollowFocus, wheelLines, runningWheelJobs, hasRunningWheel,
    totalWheelSentCount, currentWheelJob, currentWheelRunning, activeDesktopAccountUid,
    authoritativeTextLimit, effectiveTextMaxLength, stickerDraft, draftTooLong, roomPacks,
    replayPacks, generalPacks, hasVisualEmotes, activeReplayDraft, draftPreviewEmote,
    desktopExpectedAccountUid,
  } = state

  const [roomPickerOpen, setRoomPickerOpen] = createSignal(false)
  const [commerceTargetId, setCommerceTargetId] = createSignal<string | undefined>(undefined)
  const [commerceTargetRemoved, setCommerceTargetRemoved] = createSignal(false)
  const [giftFollowFocus, setGiftFollowFocus] = createSignal(true)
  const [scFollowFocus, setScFollowFocus] = createSignal(false)
  const [commerceSwitchDir, setCommerceSwitchDir] = createSignal<'left' | 'right' | 'none'>('none')
  const [bubbleGlide, setBubbleGlide] = createSignal<'left' | 'right' | ''>('')
  let bubbleGlideTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(bubbleGlideTimer))

  const commerceAccount = createMemo(() =>
    resolveCommerceAccount(props.desktopMode, props.desktopAccountStatus),
  )

  // Gift ↔ SC is one continuous visit. A new visit always starts from the
  // visible composer target, never from a previous recipient or a fallback room.
  const inCommerce = createMemo(() => tab() === 'gift' || tab() === 'superchat')

  function lockRecipient(biliId: string | undefined) {
    setCommerceTargetId(biliId)
    setCommerceTargetRemoved(!biliId)
  }

  function selectGiftRecipient(biliId: string) {
    setGiftFollowFocus(false)
    setScFollowFocus(false)
    lockRecipient(biliId)
  }

  function selectScRecipient(biliId: string) {
    setScFollowFocus(false)
    setGiftFollowFocus(false)
    lockRecipient(biliId)
  }

  function toggleGiftFollowFocus(follow: boolean) {
    setGiftFollowFocus(follow)
    if (follow) {
      lockRecipient(targetBiliId())
    }
  }

  function toggleScFollowFocus(follow: boolean) {
    setScFollowFocus(follow)
    if (follow) {
      lockRecipient(targetBiliId())
    }
  }

  createEffect(
    () => ({
      open: props.open,
      active: inCommerce(),
      mode: tab(),
      giftFollow: giftFollowFocus(),
      scFollow: scFollowFocus(),
      focusTarget: targetBiliId(),
      locked: commerceTargetId(),
      rooms: props.rooms,
    }),
    ({ open, active, mode, giftFollow, scFollow, focusTarget, locked, rooms }) => {
      if (!open && active) setTab('none')
      if (!open || !active) {
        setCommerceTargetId(undefined)
        setCommerceTargetRemoved(false)
        setGiftFollowFocus(true)
        setScFollowFocus(false)
        setCommerceSwitchDir('none')
        return
      }
      const following = (mode === 'gift' && giftFollow) || (mode === 'superchat' && scFollow)
      if (following) {
        if (focusTarget !== locked) {
          setCommerceTargetId(focusTarget)
          setCommerceTargetRemoved(!focusTarget || !rooms.some(room => room.biliId === focusTarget && room.live !== false))
          return
        }
      }
      if (!rooms.some(room => room.biliId === locked && room.live !== false)) {
        // Rejoining the wall or starting a new stream must not revive a quote.
        setCommerceTargetRemoved(true)
      }
    },
  )

  function openCommerceTab(next: 'gift' | 'superchat') {
    const prev = tab()
    if (!inCommerce()) {
      setGiftFollowFocus(true)
      setScFollowFocus(false)
      setCommerceSwitchDir('none')
      lockRecipient(targetBiliId())
    } else if (prev !== next) {
      const dir = next === 'superchat' ? 'right' : 'left'
      setCommerceSwitchDir(dir)
      setBubbleGlide(dir)
      clearTimeout(bubbleGlideTimer)
      bubbleGlideTimer = setTimeout(() => setBubbleGlide(''), 360)
      if (next === 'superchat') setScFollowFocus(false)
    } else {
      setCommerceSwitchDir('none')
    }
    setTab(prev === next ? 'none' : next)
  }

  function rawRoomName(id?: string) {
    return props.rooms.find(room => room.biliId === id)?.name
  }

  function roomName(id?: string) {
    const name = rawRoomName(id)
    return name && props.rooms.some(room => room.biliId !== id && room.name === name)
      ? `${name} ${id}` : name
  }

  const notice = createMemo<ReturnType<typeof status>>(() => {
    const receipt = status()
    if (!missingTarget()) return receipt
    const message = sending() ? '固定的房间已移除，正在等待回执。' : '固定的房间已移除，草稿已保留。请重新选房。'
    return { tone: 'error', kind: receipt?.kind, text: receipt ? `${receipt.text} ${message}` : message }
  })

  // Opening an auxiliary popover closes the room picker; switching rooms keeps the active popover open.
  createEffect(() => tab(), current => {
    if (current !== 'none') setRoomPickerOpen(false)
  })
  createEffect(() => props.open, open => {
    if (!open) setRoomPickerOpen(false)
  })

  // A room may leave and rejoin while a wheel request owns the send queue. Losing
  // a target or a grant invalidates this turn permanently, up to actual dispatch.
  const [waiting, setWaiting] = createSignal<{ roomId: string; controller: AbortController }>()
  createEffect(() => {
    const pending = waiting()
    if (!pending) return
    if (!canManualSend() || !props.rooms.some(room => room.biliId === pending.roomId)) return pending.controller
  }, controller => controller?.abort())

  let sendInFlight = false
  let panelRef: HTMLElement | undefined
  let inputRef: HTMLInputElement | undefined
  let emotesToggleRef: HTMLButtonElement | undefined
  let wheelToggleRef: HTMLButtonElement | undefined
  let giftToggleRef: HTMLButtonElement | undefined
  let scToggleRef: HTMLButtonElement | undefined

  const wheelAlerts = createMemo(() => Object.values(wheelJobs()).filter(job => job.alert))
  const closedNotice = createMemo(() => !props.open && status()?.tone === 'error' ? status() : null)
  const showStrip = createMemo(() => !props.open && Boolean(hasRunningWheel() || closedNotice() || wheelAlerts().length))

  // Both the input and the collapsed job list can wrap above the room toolbar.
  function activePanel() {
    if (!props.rooms.length) return
    if (props.open) return 'composer'
    if (showStrip()) return 'strip'
  }

  // Unmount the live controls immediately, especially payment confirmations.
  // Only the measured glass surface may outlive a closed panel. It never
  // contains a draft or participates in the focus-bar layout.
  const barPresence = createPanelPresence(() => Boolean(activePanel()))
  const currentTool = () => props.open && tab() !== 'none' ? tab() : undefined
  const toolPresence = createPanelContent(currentTool)
  let barSize: { width: string; height: string } | undefined
  let toolSize: { width: string; height: string } | undefined

  createEffect(currentTool, tool => {
    const panel = panelRef?.querySelector<HTMLElement>('.composer-popover')
    if (!tool || !panel) return
    toolSize = undefined
    const opener = tool === 'gift' ? giftToggleRef : tool === 'superchat' ? scToggleRef
      : tool === 'emotes' ? emotesToggleRef : wheelToggleRef
    const observer = new ResizeObserver(() => {
      toolSize = { width: panel.offsetWidth + 'px', height: panel.offsetHeight + 'px' }
      if (!opener) return
      const button = opener.getBoundingClientRect()
      const offset = button.left + button.width / 2 - panel.getBoundingClientRect().left
      panel.style.transformOrigin = Math.min(panel.offsetWidth, Math.max(0, offset)) + 'px bottom'
    })
    observer.observe(panel)
    return () => observer.disconnect()
  })

  createEffect(activePanel, mode => {
    const panel = panelRef
    const wall = panel?.parentElement
    if (!mode || !panel || !wall) return
    barSize = undefined
    const observer = new ResizeObserver(() => {
      barSize = { width: panel.offsetWidth + 'px', height: panel.offsetHeight + 'px' }
      wall.style.setProperty('--composer-height', barSize.height)
    })
    observer.observe(panel)
    return () => {
      observer.disconnect()
      wall.style.removeProperty('--composer-height')
    }
  })

  const { stopWheelJob, stopAllWheelJobs, startWheelForRoom } = useWheelJobs(props, state)

  // A tool's feedback must not replace an unresolved delivery warning.
  function showToolStatus(message: NonNullable<ReturnType<typeof status>>) {
    setStatus(previous => previous?.unconfirmed ? previous : message)
  }

  // Wheel shortcuts may contain resolved room history and host names, just
  // like phrases inserted directly from the library.
  function insertRoomDraft(roomId: string | undefined, line: string, emote?: RoomEmoteItem) {
    if (!roomId || roomId !== targetBiliId() || sendInFlight || sending()) return
    setLibraryDraftRoom(roomId)
    setSelectedEmote(emote ? { emote, originRoomId: roomId } : null)
    setDraft({
      text: line,
      replayDraft: emote && emote.dmType === 0 && emote.url && line === emote.token
        ? { roomId, emote, start: 0, end: line.length }
        : null,
    })
    setStatus(null)
    setTab('none')
    inputRef?.focus({ preventScroll: true })
  }

  async function submitDanmaku(event?: SubmitEvent, directEmote?: RoomEmoteItem) {
    event?.preventDefault()
    if (sendInFlight || sending()) return
    const blockReason = desktopBlockReason()
    if (blockReason) {
      setStatus({ tone: 'info', text: blockReason })
      return
    }
    const capturedAccountUid = activeDesktopAccountUid()
    const intendedAccountUid = desktopExpectedAccountUid(capturedAccountUid)
    const currentBiliId = targetBiliId()
    const currentRoomName = roomName(currentBiliId)
    const currentCatalog = catalog()
    const currentMaxLength = effectiveTextMaxLength()
    const submittedDraft = draft()
    const currentText = submittedDraft.text
    const currentSelectedEmote = selectedEmote()
    const currentLibraryDraftRoom = libraryDraftRoom()
    const currentStickerDraft = stickerDraft()

    if (!currentBiliId || (!directEmote && currentLibraryDraftRoom && currentLibraryDraftRoom !== currentBiliId)) return
    if (!directEmote && currentLibraryDraftRoom && currentStickerDraft && !currentCatalog?.packs.some(pack =>
      pack.emotes.some(item => item.unique === currentSelectedEmote?.emote.unique && item.dmType === 1 && item.unlocked !== false))) {
      setStatus({ tone: 'error', text: '当前房间的表情已不可用，请重新选择。' })
      return
    }
    const resolved = directEmote
      ? resolveEmoteForRoom({ text: directEmote.token, emote: directEmote, originRoomId: currentBiliId }, currentBiliId, currentCatalog)
      : currentSelectedEmote && currentText.trim() === currentSelectedEmote.emote.token
        ? resolveEmoteForRoom({ text: currentText, emote: currentSelectedEmote.emote, originRoomId: currentSelectedEmote.originRoomId }, currentBiliId, currentCatalog)
        : resolveEmoteForRoom({ text: currentText }, currentBiliId, currentCatalog)

    if (!resolved.payload.text) return
    const textPoints = codePointLength(resolved.payload.text)
    if (resolved.payload.dmType !== 1 && textPoints > currentMaxLength) {
      setStatus({ tone: 'error', text: `超出字数上限（${textPoints}/${currentMaxLength}）。` })
      return
    }

    // Focus the draft before disabling the send/sticker button. A late
    // reply must not steal focus from a tool opened while waiting.
    inputRef?.focus({ preventScroll: true })
    sendInFlight = true
    setStatus(null)
    setSending(true)
    try {
      const sendPayload = intendedAccountUid ? { ...resolved.payload, accountUid: intendedAccountUid } : resolved.payload
      const controller = new AbortController()
      setWaiting({ roomId: currentBiliId, controller })
      const result = await props.sendQueue.enqueue<SendDanmakuResult>({
        priority: 'manual',
        signal: AbortSignal.any([composerLifetime.signal, controller.signal]),
        beforeDispatch: () => {
          if (props.desktopMode && capturedAccountUid && untrack(activeDesktopAccountUid) !== capturedAccountUid) {
            return { ok: false, reason: '当前本机 B 站账号已切换，已取消发送。' }
          }
          if (!untrack(canManualSend)) {
            return { ok: false, reason: untrack(desktopBlockReason) ?? '弹幕发送授权已关闭，已取消发送。' }
          }
          if (!untrack(() => props.rooms.some(r => r.biliId === currentBiliId))) {
            return { ok: false, reason: '目标直播间已移除，已取消发送。' }
          }
          return { ok: true }
        },
        run: () => {
          setWaiting(undefined)
          return sendDanmaku(sendPayload)
        },
        onCancelled: reason => ({ ok: false, code: 'unavailable', error: reason }),
      }).catch(() => unknownSendFailure)
      if (composerLifetime.signal.aborted) return
      const kind = receiptKind(result)
      if (result.ok) {
        props.onDanmakuSent?.({ source: 'manual', roomId: currentBiliId, messageId: result.messageId, text: resolved.payload.text })
        const tag = resolved.switchedToRoomEmote ? '（已自动匹配房间专属表情）' : resolved.fallbackToText ? '（已降级为文本发送）' : ''
        setStatus({ tone: 'ok', kind, text: `已发往「${currentRoomName}」${tag}` })
        // A late receipt still belongs to this exact draft, even after a room change.
        if (!directEmote && untrack(draft) === submittedDraft) {
          setLibraryDraftRoom(undefined)
          setDraft({ text: '', replayDraft: null })
          setSelectedEmote(null)
        }
      } else {
        const message = result.delivery === 'unknown'
          ? (result.error.includes('直播间核对') ? result.error : `请到直播间核对后再发。原因：${result.error}`)
          : result.error
        const unconfirmed = result.delivery === 'unknown'
        setStatus({ tone: 'error', kind, text: `「${currentRoomName}」${message}`, unconfirmed })
      }
    } finally {
      setWaiting(undefined)
      sendInFlight = false
      setSending(false)
    }
  }

  function handleEmoteClick(emote: RoomEmoteItem, isReplay = false) {
    if (sendInFlight || sending()) return
    const biliId = targetBiliId()
    if (!isReplay && emote.dmType === 1) {
      const blockReason = desktopBlockReason()
      if (blockReason) {
        if (biliId) {
          setDraft({ text: emote.token, replayDraft: null })
          setSelectedEmote({ emote, originRoomId: biliId })
        }
        setStatus({ tone: 'info', text: blockReason })
        return
      }
      void submitDanmaku(undefined, emote)
    } else if (isReplay) {
      if (!biliId) return
      setDraft(previous => applyReplayEmotePick(previous, biliId, emote))
      setSelectedEmote({ emote, originRoomId: biliId })
      setStatus(null)
      inputRef?.focus({ preventScroll: true })
    } else {
      setDraft(previous => updateDraftText(previous, previous.text ? `${previous.text}${emote.token}` : emote.token))
      setSelectedEmote({ emote, originRoomId: biliId ?? '' })
      inputRef?.focus({ preventScroll: true })
    }
  }

  function handleComposerKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return
    const currentTab = tab()
    if (event.key !== 'Escape' || event.defaultPrevented || currentTab === 'none') return
    event.preventDefault()
    event.stopPropagation()
    const trigger = currentTab === 'emotes'
      ? emotesToggleRef
      : currentTab === 'gift'
        ? giftToggleRef
        : currentTab === 'superchat'
          ? scToggleRef
          : wheelToggleRef
    setTab('none')
    trigger?.focus()
  }

  function roomNameForJob(job: WheelJobView): string {
    if (job.nextAt === undefined && job.lastTarget) return job.lastTarget
    const effectiveId = job.followFocus ? focusId() : job.jobRoomId
    return roomName(effectiveId)
      ?? roomName(job.jobRoomId)
      ?? job.jobRoomId
  }

  const multipleWheels = createMemo(() => runningWheelJobs().length > 1)

  function wheelJobLabel(job: WheelJobView, separateId = false) {
    const owner = separateId
      ? rawRoomName(job.jobRoomId) ?? '已移除'
      : roomName(job.jobRoomId) ?? `${job.jobRoomId}（已移除）`
    return job.followFocus && job.jobRoomId !== focusId() ? `${owner} · 跟随 ${roomNameForJob(job)}` : owner
  }

  function wheelPhaseForJob(job: WheelJobView | undefined): string {
    if (!job?.running) return '安全间隔 ≥ 3s'
    if (job.nextAt === undefined) return '发送中'
    const remaining = Math.max(0, (job.nextAt - nowTick()) / 1000)
    return `下条 ${remaining.toFixed(1)}s`
  }

  const currentWheelTargetRoom = createMemo(() => {
    const job = currentWheelJob()
    const followsFocus = job?.running ? job.followFocus : wheelFollowFocus()
    const id = followsFocus ? focusId() : targetBiliId()
    return props.rooms.find(r => r.biliId === id) ?? targetRoom()
  })

  // Treat standalone wordbank config ('library') as keeping the wheel icon pressed.
  const tabValue = createMemo<PanelTab[]>(() => {
    const current = tab()
    if (current === 'none' || current === 'gift' || current === 'superchat') return []
    if (current === 'library') return ['wheel']
    return [current]
  })
  const libraryRoomId = createMemo(() => tab() === 'library' ? targetRoom()?.biliId : undefined)

  return (
    <Show when={props.rooms.length > 0}>
      <Show when={barPresence.shown() && barPresence.leaving() && barSize}>
        <span class="danmaku-composer composer-surface-exit" aria-hidden="true" inert style={barSize} />
      </Show>
      <Switch>
        <Match when={showStrip()}>
          <div
            ref={el => { panelRef = el }}
            class="composer-wheel-strip"
            data-testid="danmaku-composer-collapsed"
            data-agent-hidden=""
          >
            <Show when={closedNotice() || wheelAlerts().length}>
              <div class="composer-alerts">
                <Show when={closedNotice()}>
                  {message => (
                    <div class="composer-alert" role="status">
                      {message().text}
                      <button type="button" class="quiet-button" onClick={() => props.onOpenChange(true)}>查看草稿</button>
                      <button type="button" class="icon-button" aria-label="关闭发送提示" onClick={() => setStatus(null)}><X size={13} /></button>
                    </div>
                  )}
                </Show>
                <For each={wheelAlerts()} keyed={job => job.jobRoomId}>
                  {job => (
                    <div class="composer-alert" role="status" data-testid="wheel-alert">
                      独轮车已停止 · {job().alert}
                      <button type="button" class="icon-button" aria-label="关闭独轮车提示" onClick={() => {
                        const id = job().jobRoomId
                        setWheelJobs(previous => ({ ...previous, [id]: { ...previous[id], alert: undefined } }))
                      }}><X size={13} /></button>
                    </div>
                  )}
                </For>
              </div>
            </Show>
            <Show when={hasRunningWheel()}>
              <div class="wheel-live-pill" role="status" data-testid="wheel-running-pill">
                <i aria-hidden="true" />
                <Show
                  when={runningWheelJobs().length === 1}
                  fallback={(
                    <span>
                      独轮车运行中（{runningWheelJobs().length} 个房间） · 累计已发 {totalWheelSentCount()} 条
                    </span>
                  )}
                >
                  <span title={wheelJobLabel(runningWheelJobs()[0])}>
                    独轮车运行中 · {roomNameForJob(runningWheelJobs()[0])} · {wheelPhaseForJob(runningWheelJobs()[0])} · 已发 {runningWheelJobs()[0].sentCount} 条
                    <Show when={runningWheelJobs()[0].followFocus && runningWheelJobs()[0].nextAt && runningWheelJobs()[0].lastTarget}>
                      {last => <> · 上条发往{last()}</>}
                    </Show>
                  </span>
                </Show>
                <button
                  type="button"
                  class="quiet-button compact-btn"
                  onClick={() => { setTab('wheel'); props.onOpenChange(true) }}
                >
                  展开面板
                </button>
                <button
                  type="button"
                  class="wheel-stop-mini"
                  aria-label={multipleWheels() ? '停止全部独轮车' : '停止独轮车'}
                  onClick={() => stopAllWheelJobs('已手动停止独轮车。')}
                >
                  <Square size={10} />{multipleWheels() ? '全停' : '停'}
                </button>
                <Show when={multipleWheels()}>
                  <div class="wheel-room-stops">
                    <For each={runningWheelJobs()} keyed={job => job.jobRoomId}>
                      {job => (
                        <button
                          type="button"
                          class="quiet-button compact-btn"
                          aria-label={`停止 ${wheelJobLabel(job())} 独轮车`}
                          title={wheelJobLabel(job())}
                          onClick={() => stopWheelJob(job().jobRoomId, '已手动停止独轮车。')}
                        >
                          停 <span>{rawRoomName(job().jobRoomId) ?? '已移除'}</span>
                          <bdi>{job().jobRoomId}</bdi>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </Show>
          </div>
        </Match>

        <Match when={props.open}>
          <section
            ref={el => { panelRef = el }}
            class="danmaku-composer"
            aria-label="发送弹幕面板"
            data-testid="danmaku-composer"
            data-agent-hidden=""
            onKeyDown={handleComposerKeyDown}
          >
            <div class="composer-overlays">
              <Show when={notice()} fallback={(
                <Show when={desktopBlockReason()}>
                  {reason => (
                    <p class="composer-status is-info" role="status" data-testid="composer-readonly-note">
                      {reason()}
                    </p>
                  )}
                </Show>
              )}>
                {current => (
                  <p class={`composer-status is-${current().tone}`} role="status" data-testid="composer-status"
                    data-result={current().kind}>
                    <Show when={current().kind}>
                      <span aria-hidden="true"><ReceiptIcon kind={current().kind} /></span>
                    </Show>
                    {current().text}
                  </p>
                )}
              </Show>

              <Show when={toolPresence.leaving() && toolPresence.value() && toolSize}>
                <span
                  class="composer-surface-exit"
                  data-tool={toolPresence.value()}
                  aria-hidden="true"
                  inert
                  style={toolSize}
                />
              </Show>
              <Show when={tab() === 'emotes'}>
                <EmoteMiniPopover
                  roomName={roomName(targetBiliId())}
                  loading={emotesLoading()}
                  sending={sending()}
                  desktopMode={props.desktopMode}
                  desktopSignedIn={Boolean(activeDesktopAccountUid() && props.desktopAccountStatus?.authorized && !props.desktopAccountStatus.purgePending)}
                  desktopBlockReason={desktopBlockReason()}
                  catalog={catalog()}
                  roomPacks={roomPacks()}
                  replayPacks={replayPacks()}
                  generalPacks={generalPacks()}
                  activeReplayEmoteUnique={activeReplayDraft()?.emote.unique}
                  onRefresh={() => setEmoteRefreshTick(t => t + 1)}
                  onPickEmote={(emote, isReplay) => handleEmoteClick(emote, isReplay)}
                  onClose={() => setTab('none')}
                />
              </Show>

              <Show when={libraryRoomId()} keyed>
                {roomId => (
                  <SupportLibrary
                    catalog={catalog()}
                    mixer={props.mixer}
                    mixerRoomId={targetRoom()?.roomId ?? ''}
                    roomId={roomId}
                    displayRoom={roomName(roomId)}
                    host={targetRoom()?.host || targetRoom()?.name || ''}
                    history={props.history}
                    maxLength={effectiveTextMaxLength()}
                    sending={sending()}
                    onClose={() => setTab('none')}
                    onApplyToWheel={(lines, skippedMissing) => {
                      updateWheelConfig(roomId, { raw: lines.join('\n') })
                      const suffix = skippedMissing > 0 ? `（已跳过 ${skippedMissing} 条缺变量的模板）` : ''
                      showToolStatus({ tone: 'ok', text: `已同步 ${lines.length} 条词句至独轮车${suffix}` })
                      setTab('wheel')
                    }}
                    onDraft={(line, emote) => insertRoomDraft(roomId, line, emote)}
                  />
                )}
              </Show>

              <Show when={tab() === 'wheel'}>
                <WheelDeckPopover
                  targetBiliId={targetBiliId()}
                  targetRoomName={roomName(targetBiliId())}
                  targetWheelRoomName={roomName(currentWheelTargetRoom()?.biliId)}
                  rooms={props.rooms}
                  runningWheelJobs={runningWheelJobs()}
                  multipleWheels={multipleWheels()}
                  currentWheelJob={currentWheelJob()}
                  currentWheelRunning={currentWheelRunning()}
                  canManualSend={canManualSend()}
                  sending={sending()}
                  desktopBlockReason={desktopBlockReason()}
                  wheelRaw={wheelRaw()}
                  wheelMode={wheelMode()}
                  wheelInterval={wheelInterval()}
                  wheelJitter={wheelJitter()}
                  wheelMaxCount={wheelMaxCount()}
                  wheelAntiDup={wheelAntiDup()}
                  wheelFollowFocus={wheelFollowFocus()}
                  wheelLines={wheelLines()}
                  antiDupId={antiDupId}
                  followFocusId={followFocusId}
                  wheelJobLabel={wheelJobLabel}
                  wheelPhaseForJob={wheelPhaseForJob}
                  onUpdateConfig={patch => updateWheelConfig(targetBiliId(), patch)}
                  onSelectRoom={biliId => setManualTargetId(biliId)}
                  onStartWheel={() => startWheelForRoom(targetBiliId())}
                  onStopWheel={biliId => stopWheelJob(biliId, '已手动停止独轮车。')}
                  onInsertPhrase={phrase => insertRoomDraft(targetBiliId(), phrase)}
                  onOpenWordbankConfig={() => setTab('library')}
                  onClose={() => setTab('none')}
                />
              </Show>

              <Show when={tab() === 'gift'}>
                <GiftDockPopover
                  account={commerceAccount()}
                  accountRevision={props.desktopEmoteRevision}
                  rooms={props.rooms}
                  targetRoomId={commerceTargetId()}
                  composerRoomId={targetBiliId()}
                  targetRemoved={commerceTargetRemoved()}
                  followFocus={giftFollowFocus()}
                  onToggleFollowFocus={toggleGiftFollowFocus}
                  anchorButtonRef={() => giftToggleRef}
                  enterDirection={commerceSwitchDir()}
                  onSelectTarget={selectGiftRecipient}
                  onClose={() => {
                    setTab('none')
                    giftToggleRef?.focus()
                  }}
                />
              </Show>

              <Show when={tab() === 'superchat'}>
                <SuperChatComposerPopover
                  account={commerceAccount()}
                  accountRevision={props.desktopEmoteRevision}
                  rooms={props.rooms}
                  targetRoomId={commerceTargetId()}
                  composerRoomId={targetBiliId()}
                  targetRemoved={commerceTargetRemoved()}
                  followFocus={scFollowFocus()}
                  onToggleFollowFocus={toggleScFollowFocus}
                  anchorButtonRef={() => scToggleRef}
                  enterDirection={commerceSwitchDir()}
                  onSelectTarget={selectScRecipient}
                  onClose={() => {
                    setTab('none')
                    scToggleRef?.focus()
                  }}
                />
              </Show>
            </div>

            <div class="composer-dock-row">
              <form class="composer-bar" onSubmit={event => void submitDanmaku(event)}>
                <ComposerRoomPicker
                  rooms={props.rooms}
                  autoTargetBiliId={autoTargetBiliId()}
                  manualTargetId={manualTargetId()}
                  missingTarget={missingTarget()}
                  followMode={props.followMode}
                  open={roomPickerOpen()}
                  onOpenChange={open => setRoomPickerOpen(open)}
                  onSelectManual={biliId => {
                    setManualTargetId(biliId)
                    if (!status()?.unconfirmed) setStatus(null)
                  }}
                  onToggleFollow={follow => {
                    if (follow) {
                      setManualTargetId(undefined)
                      if (!status()?.unconfirmed) setStatus(null)
                    }
                  }}
                  onCopiedRoomId={room => {
                    if (props.open && roomPickerOpen()) showToolStatus({ tone: 'ok', text: `已复制 ${room.name} 房号 ${room.biliId}` })
                  }}
                  onCopyRoomIdFailed={room => {
                    if (props.open && roomPickerOpen()) showToolStatus({ tone: 'error', text: `无法写入剪贴板，请手动复制 ${room.name} 房号 ${room.biliId}` })
                  }}
                  onRequestFocusInput={() => inputRef?.focus({ preventScroll: true })}
                />

                <div class={['composer-input-wrap', { 'has-draft-emote': Boolean(draftPreviewEmote()) }]}>
                  <Show when={draftPreviewEmote()}>
                    {emote => (
                      <span class="composer-draft-emote" data-testid="composer-draft-emote" title={`已选表情 ${emote().token}`}>
                        <img src={emote().url} alt={emote().token} referrerpolicy="no-referrer" />
                      </span>
                    )}
                  </Show>
                  <input
                    ref={el => {
                      inputRef = el
                      queueMicrotask(() => { if (el.isConnected) el.focus({ preventScroll: true }) })
                    }}
                    type="text"
                    aria-label="发送弹幕内容"
                    value={text()}
                    maxlength={DANMAKU_TEXT_TRANSPORT_MAX_LENGTH * 2 + 20}
                    readonly={sending()}
                    placeholder={`发弹幕到 ${roomName(targetBiliId()) ?? '直播间'}…`}
                    onInput={event => {
                      const nextValue = event.currentTarget.value
                      // Appending text to a room phrase does not make it portable.
                      if (!nextValue.trim()) setLibraryDraftRoom(undefined)
                      setDraft(previous => updateDraftText(previous, nextValue))
                      if (status()?.tone === 'error') setStatus(null)
                    }}
                  />
                  <span class={['composer-counter', { 'is-over': draftTooLong() }]}>
                    {stickerDraft()
                      ? '表情'
                      : authoritativeTextLimit() !== undefined
                        ? `${codePointLength(text().trim())}/${authoritativeTextLimit()}`
                        : `${codePointLength(text().trim())}`}
                  </span>

                  <ToggleGroup
                    class="composer-tool-group is-inline-tools"
                    aria-label="发送弹幕辅助面板"
                    value={tabValue()}
                    disabled={!targetBiliId()}
                    deselectable
                    onValueChange={next => {
                      const chosen = (next[0] as PanelTab | undefined) ?? 'none'
                      setTab(chosen)
                    }}
                  >
                    <Toggle
                      ref={el => { emotesToggleRef = el }}
                      value="emotes"
                      class={'icon-button composer-tool-btn is-inline' + (tab() === 'emotes' ? ' is-active' : '') + (hasVisualEmotes() ? ' has-emotes' : '')}
                      aria-label="打开房间表情包"
                      title="房间表情"
                    >
                      <Smile size={14.5} strokeWidth={1.75} />
                    </Toggle>

                    <Toggle
                      ref={el => { wheelToggleRef = el }}
                      value="wheel"
                      class={'icon-button composer-tool-btn is-inline' + (tab() === 'wheel' || tab() === 'library' ? ' is-active' : '') + (hasRunningWheel() ? ' is-running' : '')}
                      aria-label="打开独轮车"
                      title={hasRunningWheel()
                        ? `独轮车运行中（${runningWheelJobs().length} 个房间，累计已发 ${totalWheelSentCount()} 条）`
                        : '独轮车与词库'}
                    >
                      <Repeat size={14.5} strokeWidth={1.75} />
                      <Show when={hasRunningWheel()}>
                        <i class="composer-tool-run-dot" aria-hidden="true" />
                      </Show>
                    </Toggle>
                  </ToggleGroup>
                </div>

                <button
                  type="submit"
                  class="add-button composer-send-btn"
                  aria-label={sending() ? '发送中' : '发送'}
                  disabled={!targetBiliId() || !canManualSend() || sending() || !text().trim() || draftTooLong()}
                  title={desktopBlockReason()}
                >
                  <Send size={12.5} strokeWidth={1.85} />
                  <span class="composer-send-label">{sending() ? '发送中' : '发送'}</span>
                </button>

                <button
                  type="button"
                  class="icon-button composer-close-btn"
                  aria-label="收起发送弹幕面板"
                  title="收起"
                  onClick={() => { setTab('none'); setRoomPickerOpen(false); props.onOpenChange(false) }}
                >
                  <X size={14} strokeWidth={1.8} />
                </button>
              </form>

              <div
                class="composer-commerce-island"
                role="group"
                aria-label="直播间消费入口"
                data-testid="commerce-island"
                data-active={tab() === 'gift' ? 'gift' : tab() === 'superchat' ? 'sc' : 'none'}
              >
                <span
                  class={['composer-commerce-bubble', {
                    'is-gliding-right': bubbleGlide() === 'right',
                    'is-gliding-left': bubbleGlide() === 'left',
                  }]}
                  aria-hidden="true"
                />
                <button
                  ref={el => { giftToggleRef = el }}
                  type="button"
                  class={['icon-button composer-tool-btn composer-commerce-btn', { 'is-active': tab() === 'gift' }]}
                  aria-label="打开礼物与背包"
                  aria-pressed={tab() === 'gift' ? 'true' : 'false'}
                  title="礼物与背包"
                  data-testid="open-gift-dock"
                  onClick={() => openCommerceTab('gift')}
                >
                  <Gift size={15} strokeWidth={1.75} />
                </button>
                <span class="composer-commerce-sep" aria-hidden="true" />
                <button
                  ref={el => { scToggleRef = el }}
                  type="button"
                  class={['icon-button composer-tool-btn composer-commerce-btn', { 'is-active': tab() === 'superchat' }]}
                  aria-label="打开醒目留言"
                  aria-pressed={tab() === 'superchat' ? 'true' : 'false'}
                  title="醒目留言（SC）"
                  data-testid="open-sc-composer"
                  onClick={() => openCommerceTab('superchat')}
                >
                  <SuperChatIcon size={15} strokeWidth={1.75} />
                </button>
              </div>
            </div>
          </section>
        </Match>
      </Switch>
    </Show>
  )
}
