import { receiptKind, ReceiptIcon } from './ComposerFlight.tsx'
import { NumberField } from './NumberField.tsx'
import { createEffect, createMemo, createSignal, For, Match, Show, Switch, untrack } from 'solid-js'
import { BookOpen, Check, Play, Repeat, Send, Smile, Square, X } from './icons.tsx'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/solid/checkbox'
import { Toggle, ToggleGroup } from '@ui-sdk/solid/toggle'
import type { RoomEmoteItem, SendDanmakuResult } from './live-danmaku.ts'
import {
  applyReplayEmotePick,
  DANMAKU_TEXT_TRANSPORT_MAX_LENGTH,
  resolveEmoteForRoom,
  sendDanmaku,
  updateDraftText,
} from './danmaku-send.ts'
import {
  codePointLength,
  defaultWheelPresets,
  maxWheelIntervalSec,
  minWheelIntervalSec,
  type WheelMode,
} from './danmaku-wheel.ts'
import { ChoiceSelect, choices, type Choice } from './ChoiceSelect.tsx'
import { SupportLibrary } from './SupportLibrary.tsx'
import {
  type PanelTab,
  unknownSendFailure,
  type WheelJobView,
  type ComposerProps,
} from './composer-types.ts'
import { useComposerState } from './use-composer-state.ts'
import { useWheelJobs } from './use-wheel-jobs.ts'

export type { ComposerRoom } from './composer-types.ts'

const wheelModes = choices({ sequential: '顺序循环', random: '随机抽取', single: '单句重复' })
const wheelJitters = choices({ 0: '关闭', 1: '±1 秒', 2: '±2 秒' })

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
  const targets = createMemo(() => {
    const automatic = props.rooms.find(room => room.biliId === autoTargetBiliId())
    const options: Choice[] = []
    if (automatic) {
      const follow = props.followMode === 'clicked' ? '跟随点选' : '跟随主焦点'
      options.push({
        value: 'follow', label: automatic.name, roomId: automatic.biliId, pinned: true,
        action: manualTargetId() !== undefined ? `恢复${follow}` : follow, badge: '跟随',
      })
    }
    for (const room of props.rooms) {
      const same = room.biliId === autoTargetBiliId()
      options.push({
        value: room.biliId, label: room.name, roomId: room.biliId, badge: '固定',
        menuBadge: same ? (manualTargetId() === room.biliId ? '已固定' : '固定此房') : undefined,
      })
    }
    return options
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
  let libraryToggleRef: HTMLButtonElement | undefined

  const wheelAlerts = createMemo(() => Object.values(wheelJobs()).filter(job => job.alert))
  const closedNotice = createMemo(() => !props.open && status()?.tone === 'error' ? status() : null)
  const showStrip = createMemo(() => !props.open && Boolean(hasRunningWheel() || closedNotice() || wheelAlerts().length))

  // Both the input and the collapsed job list can wrap above the room toolbar.
  function activePanel() {
    if (!props.rooms.length) return
    if (props.open) return 'composer'
    if (showStrip()) return 'strip'
  }

  createEffect(activePanel, mode => {
    const panel = panelRef
    const wall = panel?.parentElement
    if (!mode || !panel || !wall) return
    const observer = new ResizeObserver(() => {
      wall.style.setProperty('--composer-height', panel.offsetHeight + 'px')
    })
    observer.observe(panel)
    return () => {
      observer.disconnect()
      wall.style.removeProperty('--composer-height')
    }
  })

  const { stopWheelJob, stopAllWheelJobs, startWheelForRoom } = useWheelJobs(props, state)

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
        inputRef?.focus()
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
      setLibraryDraftRoom(undefined)
      setDraft(previous => applyReplayEmotePick(previous, biliId, emote))
      setSelectedEmote({ emote, originRoomId: biliId })
      setStatus(null)
      inputRef?.focus()
    } else {
      setDraft(previous => updateDraftText(previous, previous.text ? `${previous.text}${emote.token}` : emote.token))
      setSelectedEmote({ emote, originRoomId: biliId ?? '' })
      inputRef?.focus()
    }
  }

  function handleComposerKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return
    const currentTab = tab()
    if (event.key !== 'Escape' || event.defaultPrevented || currentTab === 'none') return
    event.preventDefault()
    event.stopPropagation()
    const trigger = currentTab === 'emotes' ? emotesToggleRef
      : currentTab === 'wheel' ? wheelToggleRef
        : libraryToggleRef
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
  const tabValue = createMemo<PanelTab[]>(() => tab() === 'none' ? [] : [tab()])
  const libraryRoomId = createMemo(() => tab() === 'library' ? targetRoom()?.biliId : undefined)

  return (
    <Show when={props.rooms.length > 0}>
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
            <Show when={tab() === 'emotes'}>
              <div class="composer-popover emote-popover" role="region" aria-label="直播间表情包" data-testid="emote-picker">
                <div class="composer-popover-head">
                  <span>
                    <strong>{roomName(targetBiliId())}</strong> 表情包
                    <small class="emote-auto-badge">随房间自动切换</small>
                  </span>
                  <button type="button" class="icon-button" aria-label="关闭表情包" onClick={() => setTab('none')}>
                    <X size={14} />
                  </button>
                </div>

                <Show
                  when={!emotesLoading()}
                  fallback={<p class="composer-popover-empty">正在加载该直播间表情…</p>}
                >
                  <div class="emote-packs-scroll">
                    <For
                      each={roomPacks()}
                      keyed={pack => pack.id}
                      fallback={(
                        <div class="composer-popover-hint-row">
                          <p class="composer-popover-hint">
                            {catalog()?.notice ?? (
                              props.desktopMode
                                ? '请先在顶部工具栏完成本机 B 站登录，以读取房间专属表情；切换房间时会自动同步对应专属表情。'
                                : '请在直播桥接扩展中点击「授权读取直播间表情」，切换房间时会自动同步对应专属表情。'
                            )}
                          </p>
                          <button
                            type="button"
                            class="quiet-button compact-btn"
                            onClick={() => setEmoteRefreshTick(t => t + 1)}
                          >
                            刷新表情
                          </button>
                        </div>
                      )}
                    >
                      {pack => (
                        <div class="emote-pack">
                          <h4>{pack().name} <span>房间专属</span></h4>
                          <div class="emote-grid">
                            <For each={pack().emotes} keyed={emote => emote.unique}>
                              {emote => (
                                <button
                                  type="button"
                                  class="emote-item is-room"
                                  disabled={emote().unlocked === false || sending()}
                                  title={emote().unlocked === false
                                    ? `${emote().token}（未解锁）`
                                    : desktopBlockReason()
                                      ? `${emote().token}（${desktopBlockReason()}）`
                                      : `点击直接发送 ${emote().token}`}
                                  aria-label={desktopBlockReason() ? `查看房间表情 ${emote().token}` : `发送房间表情 ${emote().token}`}
                                  onClick={() => handleEmoteClick(emote())}
                                >
                                  <Show when={emote().url} fallback={<span>{emote().token}</span>}>
                                    {url => <img src={url()} alt={emote().token} referrerpolicy="no-referrer" />}
                                  </Show>
                                  <small>{emote().token.replace(/^\[|\]$/g, '')}</small>
                                </button>
                              )}
                            </For>
                          </div>
                        </div>
                      )}
                    </For>

                    <For each={replayPacks()} keyed={pack => pack.id}>
                      {pack => (
                        <div class="emote-pack" data-testid="replay-emote-pack">
                          <h4>{pack().name} <span class="is-replay">仅本地回放</span></h4>
                          <div class="emote-grid">
                            <For each={pack().emotes} keyed={emote => emote.unique}>
                              {emote => (
                                <button
                                  type="button"
                                  class={['emote-item', 'is-replay', { 'is-selected': activeReplayDraft()?.emote.unique === emote().unique }]}
                                  disabled={sending()}
                                  title={`带入发送框（仅本地预览与回显） ${emote().token}`}
                                  aria-label={`选择本地回放表情 ${emote().token}`}
                                  onClick={() => handleEmoteClick(emote(), true)}
                                >
                                  <Show when={emote().url} fallback={<span>{emote().token}</span>}>
                                    {url => <img src={url()} alt={emote().token} referrerpolicy="no-referrer" />}
                                  </Show>
                                  <small>{emote().token.replace(/^\[|\]$/g, '')}</small>
                                </button>
                              )}
                            </For>
                          </div>
                        </div>
                      )}
                    </For>

                    <For each={generalPacks()} keyed={pack => pack.id}>
                      {pack => (
                        <div class="emote-pack">
                          <h4>{pack().name}</h4>
                          <div class="emote-grid is-text">
                            <For each={pack().emotes} keyed={emote => emote.unique}>
                              {emote => (
                                <button
                                  type="button"
                                  class="emote-item"
                                  aria-label={`插入表情 ${emote().token}`}
                                  onClick={() => handleEmoteClick(emote())}
                                >
                                  <Show when={emote().url} fallback={<span>{emote().token}</span>}>
                                    {url => <img src={url()} alt={emote().token} referrerpolicy="no-referrer" />}
                                  </Show>
                                </button>
                              )}
                            </For>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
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
                  onDraft={(line, emote) => {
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
                    inputRef?.focus()
                  }}
                />
              )}
            </Show>

            <Show when={tab() === 'wheel'}>
              <div class="composer-popover wheel-popover" role="region" aria-label="独轮车控制面板" data-testid="wheel-panel">
                <div class="composer-popover-head">
                  <span>
                    <Repeat size={13} aria-hidden="true" />
                    <strong>独轮车 · {roomName(targetBiliId()) ?? ''}</strong>
                    <small class="emote-auto-badge">
                      {currentWheelRunning() ? `运行中 · ${wheelPhaseForJob(currentWheelJob())}` : '安全间隔 ≥ 3s'}
                    </small>
                  </span>
                  <button type="button" class="icon-button" aria-label="关闭独轮车面板" onClick={() => setTab('none')}>
                    <X size={14} />
                  </button>
                </div>

                <Show when={runningWheelJobs().length > 0}>
                  <div class="wheel-running-jobs" data-testid="wheel-running-jobs">
                    <For each={runningWheelJobs()} keyed={job => job.jobRoomId}>
                      {job => (
                        <div class="wheel-running-job-item" data-testid={`wheel-job-${job().jobRoomId}`}>
                          <button
                            type="button"
                            class="quiet-button compact-btn"
                            title={wheelJobLabel(job())}
                            disabled={!props.rooms.some(room => room.biliId === job().jobRoomId)}
                            onClick={() => setManualTargetId(job().jobRoomId)}
                          >
                            <Show when={multipleWheels()}>
                              <bdi>{job().jobRoomId}</bdi>
                            </Show>
                            <span class="wheel-job-name">{wheelJobLabel(job(), multipleWheels())}</span>
                            <span>· 已发 {job().sentCount} · {wheelPhaseForJob(job())}</span>
                          </button>
                          <button
                            type="button"
                            class="wheel-stop-mini"
                            aria-label={`停止 ${wheelJobLabel(job())} 独轮车`}
                            onClick={() => stopWheelJob(job().jobRoomId, '已手动停止独轮车。')}
                          >
                            <Square size={10} />停
                          </button>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <div class="wheel-presets" role="group" aria-label="独轮车预设">
                  <button type="button" class="quiet-button compact-btn" onClick={() => setTab('library')}>词库与排练</button>
                  <For each={defaultWheelPresets} keyed={preset => preset.id}>
                    {preset => (
                      <button
                        type="button"
                        class="quiet-button compact-btn"
                        onClick={() => updateWheelConfig(targetBiliId(), { raw: preset().lines.join('\n') })}
                      >
                        {preset().name}
                      </button>
                    )}
                  </For>
                </div>

                <label class="wheel-field">
                  <span>弹幕词库（每行一条，共 {wheelLines().length} 条{currentWheelRunning() ? ' · 运行中修改将用于后续轮次' : ''}）</span>
                  <textarea
                    aria-label="独轮车弹幕词库"
                    rows={4}
                    value={wheelRaw()}
                    placeholder="每行输入一条弹幕文案"
                    onInput={event => updateWheelConfig(targetBiliId(), { raw: event.currentTarget.value })}
                  />
                </label>

                <div class="wheel-grid">
                  <ChoiceSelect
                    label="顺序模式"
                    ariaLabel="独轮车顺序模式"
                    value={wheelMode()}
                    disabled={currentWheelRunning()}
                    options={wheelModes}
                    onChange={value => updateWheelConfig(targetBiliId(), { mode: value as WheelMode })}
                  />
                  <NumberField
                    label="基础间隔（秒）"
                    ariaLabel="独轮车基础间隔"
                    min={minWheelIntervalSec}
                    max={maxWheelIntervalSec}
                    value={wheelInterval()}
                    disabled={currentWheelRunning()}
                    onInput={input => {
                      const next = Math.max(minWheelIntervalSec, Math.min(maxWheelIntervalSec, Number(input.value) || minWheelIntervalSec))
                      updateWheelConfig(targetBiliId(), { interval: next })
                      if (String(next) !== input.value) input.value = String(next)
                    }}
                  />
                  <ChoiceSelect
                    label="随机抖动"
                    ariaLabel="独轮车随机抖动"
                    value={String(wheelJitter())}
                    disabled={currentWheelRunning()}
                    options={wheelJitter() > 2
                      ? [...wheelJitters, { value: String(wheelJitter()), label: `±${wheelJitter()} 秒` }]
                      : wheelJitters}
                    onChange={value => updateWheelConfig(targetBiliId(), { jitter: Number(value) })}
                  />
                  <NumberField
                    label="上限（0不限）"
                    ariaLabel="独轮车发送上限"
                    min={0}
                    max={200}
                    value={wheelMaxCount()}
                    disabled={currentWheelRunning()}
                    onInput={input => {
                      const next = Math.max(0, Math.min(200, Math.floor(Number(input.value) || 0)))
                      updateWheelConfig(targetBiliId(), { maxCount: next })
                      if (String(next) !== input.value) input.value = String(next)
                    }}
                  />
                </div>

                <div class="wheel-switches">
                  <div class="danmaku-checkbox">
                    <Checkbox
                      id={antiDupId}
                      class="sdk-checkbox"
                      aria-label="防重复微调"
                      checked={wheelAntiDup()}
                      disabled={currentWheelRunning()}
                      onCheckedChange={value => updateWheelConfig(targetBiliId(), { antiDup: value === true })}
                    >
                      <CheckboxIndicator class="sdk-checkbox-indicator">
                        <Check size={11} strokeWidth={3} aria-hidden="true" />
                      </CheckboxIndicator>
                    </Checkbox>
                    <label for={antiDupId}>防重复微调</label>
                  </div>
                  <div class="danmaku-checkbox">
                    <Checkbox
                      id={followFocusId}
                      class="sdk-checkbox"
                      aria-label="跟随当前焦点房间"
                      checked={wheelFollowFocus()}
                      disabled={currentWheelRunning()}
                      onCheckedChange={value => updateWheelConfig(targetBiliId(), { followFocus: value === true })}
                    >
                      <CheckboxIndicator class="sdk-checkbox-indicator">
                        <Check size={11} strokeWidth={3} aria-hidden="true" />
                      </CheckboxIndicator>
                    </Checkbox>
                    <label for={followFocusId}>跟随当前焦点房间</label>
                  </div>
                </div>

                <Show when={desktopBlockReason()}>
                  {reason => (
                    <p class="wheel-status-line" role="status" data-testid="wheel-desktop-blocked-note">
                      {reason()}
                    </p>
                  )}
                </Show>

                <Show when={!desktopBlockReason() && (currentWheelJob()?.note || currentWheelJob()?.lastLine)}>
                  <p class="wheel-status-line" role="status">
                    已发 {currentWheelJob()?.sentCount ?? 0} 条{currentWheelJob()?.note ? ` · ${currentWheelJob()?.note}` : ''}
                  </p>
                </Show>

                <div class="wheel-footer">
                  <span class="wheel-target-hint">
                    目标：{roomName(currentWheelTargetRoom()?.biliId)}
                  </span>
                  <Show
                    when={currentWheelRunning()}
                    fallback={(
                      <button
                        type="button"
                        class="add-button"
                        disabled={!canManualSend() || !wheelLines().length || !targetBiliId()}
                        title={desktopBlockReason()}
                        onClick={() => startWheelForRoom(targetBiliId())}
                      >
                        <Play size={12} />启动独轮车
                      </button>
                    )}
                  >
                    <button
                      type="button"
                      class="wheel-stop-btn"
                      onClick={() => {
                        const biliId = targetBiliId()
                        if (biliId) stopWheelJob(biliId, '已手动停止独轮车。')
                      }}
                    >
                      <Square size={12} />停止独轮车
                    </button>
                  </Show>
                </div>
              </div>
            </Show>

            <form class="composer-bar" onSubmit={event => void submitDanmaku(event)}>
              <ChoiceSelect
                kind="target"
                ariaLabel="目标直播间"
                value={missingTarget() ? '' : manualTargetId() ?? 'follow'}
                placeholder="重新选房"
                options={targets()}
                onChange={value => {
                  setManualTargetId(value === 'follow' ? undefined : value)
                  if (!status()?.unconfirmed) setStatus(null)
                }}
              />

              <ToggleGroup
                class="composer-tool-group"
                aria-label="发送弹幕辅助面板"
                value={tabValue()}
                disabled={!targetBiliId()}
                deselectable
                onValueChange={next => setTab((next[0] as PanelTab | undefined) ?? 'none')}
              >
                <Toggle
                  ref={el => { emotesToggleRef = el }}
                  value="emotes"
                  class={'icon-button composer-tool-btn' + (tab() === 'emotes' ? ' is-active' : '') + (hasVisualEmotes() ? ' has-emotes' : '')}
                  aria-label="打开房间表情包"
                  title="直播间表情包（自动切换）"
                >
                  <Smile size={16} />
                  <span class="composer-tool-label">表情</span>
                </Toggle>

                <Toggle
                  ref={el => { wheelToggleRef = el }}
                  value="wheel"
                  class={'icon-button composer-tool-btn' + (tab() === 'wheel' ? ' is-active' : '') + (hasRunningWheel() ? ' is-running' : '')}
                  aria-label="打开独轮车"
                  title={hasRunningWheel()
                    ? `独轮车运行中（${runningWheelJobs().length} 个房间，累计已发 ${totalWheelSentCount()} 条）`
                    : '独轮车定时打call'}
                >
                  <Repeat size={15} />
                  <Show when={multipleWheels()}>
                    <span class="composer-tool-label">{runningWheelJobs().length}</span>
                  </Show>
                </Toggle>

                <Toggle
                  ref={el => { libraryToggleRef = el }}
                  value="library"
                  class={'icon-button composer-tool-btn' + (tab() === 'library' ? ' is-active' : '')}
                  aria-label="打开弹幕词库"
                  title="弹幕词库"
                >
                  <BookOpen size={15} />
                  <span class="composer-tool-label">词库</span>
                </Toggle>
              </ToggleGroup>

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
                  disabled={sending()}
                  placeholder={`向 ${roomName(targetBiliId()) ?? '直播间'} 发送弹幕…`}
                  onInput={event => {
                    const nextValue = event.currentTarget.value
                    setLibraryDraftRoom(undefined)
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
              </div>

              <button
                type="submit"
                class="add-button composer-send-btn"
                disabled={!targetBiliId() || !canManualSend() || sending() || !text().trim() || draftTooLong()}
                title={desktopBlockReason()}
              >
                <Send size={13} strokeWidth={1.8} />{sending() ? '发送中' : '发送'}
              </button>

              <button
                type="button"
                class="icon-button"
                aria-label="收起发送弹幕面板"
                title="收起"
                onClick={() => { setTab('none'); props.onOpenChange(false) }}
              >
                <X size={15} />
              </button>
            </form>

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
          </section>
        </Match>
      </Switch>
    </Show>
  )
}
