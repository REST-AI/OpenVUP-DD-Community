import type { OwnReceipt } from './danmaku-entry.ts'
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js'
import { Portal } from '@solidjs/web'
import type { DialogFinalFocus } from '@ui-sdk/solid/dialog'
import { X } from './icons.tsx'
import { DanmakuFlow, type RoomLabels } from './DanmakuFlow.tsx'
import { liveApi, type LiveUpdate } from './live-danmaku.ts'
import type { DanmakuSetup } from './danmaku-setup.ts'
import { emptyFeed, useLiveFeed } from './use-live-feed.ts'
import { mergeRoomHistories, type Feed, type AudienceByRoom } from './live-feed-store.ts'
import { SuperChatPanel } from './SuperChatPanel.tsx'
import { SuperChatStack } from './SuperChatStack.tsx'
import type { RoomHistory } from './support-library.ts'

function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

export function LiveOverlay(props: {
  identity?: string
  onUidFeed?: (feed: Feed) => void
  historyRef?: { current: RoomHistory }
  labels: RoomLabels
  settings: DanmakuSetup
  paused: boolean
  skipRequest: number
  focusSurfaces?: ReadonlyMap<string, HTMLDivElement>
  singleRoomId?: string
  collaborationFocusId?: string
  collaborationRoomIds?: ReadonlySet<string>
  superChatOpen: boolean
  superChatFinalFocus?: DialogFinalFocus
  superChatStackVisible: boolean
  onHideSuperChats: () => void
  onOpenSuperChat?: () => void
  onCloseSuperChat: () => void
  onFocusRoom?: (biliRoomId: string) => void
  onSuperChatCountChange?: (count: number) => void
  onCountsChange?: (counts: Record<string, number>) => void
  onStatesChange?: (states: Record<string, LiveUpdate>) => void
  onAudienceChange?: (audience: AudienceByRoom) => void
  ownReceipts?: ReadonlyMap<string, OwnReceipt>
}) {
  const key = createMemo(() => [...props.labels.keys()].sort().join(','))
  const flowInstanceKey = createMemo(() => `k:${key()}`)
  const snapshot = useLiveFeed(key, () => props.identity)
  createEffect(() => snapshot().feed, feed => props.onUidFeed?.(feed))
  createEffect(() => props.onUidFeed, observe => () => observe?.(emptyFeed))
  const groupScope = createMemo(() => props.collaborationRoomIds && [...props.collaborationRoomIds].sort().join(','))
  const groupSuperChats = createMemo(() => {
    const roomIds = props.collaborationRoomIds
    const messages = snapshot().superChats
    return roomIds ? messages.filter(message => roomIds.has(message.roomId)) : messages
  })

  createEffect(
    () => ({ ref: props.historyRef, byRoom: snapshot().feed.byRoom }),
    ({ ref, byRoom }) => {
      if (ref) ref.current = byRoom
    },
  )

  createEffect(
    () => props.historyRef,
    ref => () => {
      if (ref) ref.current = {}
    },
  )

  createEffect(
    () => ({ counts: snapshot().feed.counts, callback: props.onCountsChange }),
    ({ counts, callback }) => {
      callback?.(counts)
    },
  )

  createEffect(
    () => ({ states: snapshot().states, callback: props.onStatesChange }),
    ({ states, callback }) => {
      callback?.(states)
    },
  )

  const roomAudience = createMemo(() => snapshot().audience)
  createEffect(
    () => ({ audience: roomAudience(), callback: props.onAudienceChange }),
    ({ audience, callback }) => {
      callback?.(audience)
    },
  )

  createEffect(
    () => props.onAudienceChange,
    callback => () => {
      callback?.({})
    },
  )

  createEffect(
    () => props.onSuperChatCountChange,
    callback => () => callback?.(0),
  )

  const joined = createMemo(() =>
    Object.values(snapshot().states).filter(item => item.phase === 'joined').length,
  )

  const focusEntries = createMemo(() =>
    props.focusSurfaces ? [...props.focusSurfaces.entries()] : null,
  )

  function OverlayLayer(layerProps: { roomId?: string }) {
    const isGroup = () => !!layerProps.roomId && layerProps.roomId === props.collaborationFocusId
    const state = createMemo(() => (layerProps.roomId ? snapshot().states[layerProps.roomId] : undefined))
    const history = createMemo(() => (layerProps.roomId ? snapshot().feed.byRoom[layerProps.roomId] : snapshot().feed))
    const giftHistory = createMemo(() => (layerProps.roomId ? snapshot().gifts.byRoom[layerProps.roomId] : snapshot().gifts))
    const groupRoomIds = createMemo(() => isGroup() ? props.collaborationRoomIds : undefined)
    const groupFeeds = createMemo(() => {
      const ids = groupRoomIds()
      if (!ids) return []
      const byRoom = snapshot().feed.byRoom
      return [...ids].flatMap(id => byRoom[id] ? [byRoom[id]] : [])
    }, { equals: sameItems })
    const groupGiftFeeds = createMemo(() => {
      const ids = groupRoomIds()
      if (!ids) return []
      const byRoom = snapshot().gifts.byRoom
      return [...ids].flatMap(id => byRoom[id] ? [byRoom[id]] : [])
    }, { equals: sameItems })
    const groupFeed = createMemo(() => groupRoomIds() && mergeRoomHistories(
      groupFeeds().map(room => ({ items: room.messages, total: room.total })), 300,
    ))
    const groupGifts = createMemo(() => groupRoomIds() && mergeRoomHistories(groupGiftFeeds(), 200))
    const statusPhase = createMemo(() => {
      const phase = state()?.phase
      return phase === 'retrying' || phase === 'unavailable' ? phase : undefined
    })

    return (
      <div
        class="video-danmaku-layer"
        data-testid="video-danmaku-layer"
        data-focused-room={layerProps.roomId}
        data-collaboration-rooms={isGroup() ? groupScope() : undefined}
      >
        <Show when={`${flowInstanceKey()}:${isGroup() ? groupScope() : ''}`} keyed>
          <DanmakuFlow
            messages={groupFeed()?.items ?? history()?.messages ?? []}
            total={groupFeed()?.total ?? history()?.total ?? 0}
            gifts={groupGifts()?.items ?? giftHistory()?.items ?? []}
            giftTotal={groupGifts()?.total ?? giftHistory()?.total ?? 0}
            roomMap={props.labels}
            filter={isGroup() ? undefined : layerProps.roomId}
            settings={props.settings}
            paused={props.paused}
            skipRequest={props.skipRequest}
            ownReceipts={props.ownReceipts}
            overlay
          />
        </Show>
        <Show when={statusPhase()}>
          {phase => (
            <div class={'danmaku-layer-status is-' + phase()} role="status">
              {phase() === 'retrying' ? '弹幕重连中' : '弹幕暂不可用'}
              {state()?.reason ? ' · ' + state()!.reason : ''}
            </div>
          )}
        </Show>
      </div>
    )
  }

  return (
    <>
      <Show when={props.settings.overlay}>
        <Show when={focusEntries()} fallback={<OverlayLayer />}>
          {entries => (
            <For each={entries()} keyed={([roomId]) => roomId}>
              {entry => {
                const roomId = untrack(() => entry()[0])
                const surface = createMemo(() => entry()[1])
                return (
                  <Show when={surface()} keyed>
                    {mount => (
                      <Portal mount={mount}>
                        <OverlayLayer roomId={roomId} />
                      </Portal>
                    )}
                  </Show>
                )
              }}
            </For>
          )}
        </Show>
      </Show>
      <span class="sr-only">{joined()} / {props.labels.size} 路弹幕已连接</span>
      <SuperChatStack
        messages={groupSuperChats()}
        labels={props.labels}
        filterRoomId={props.collaborationRoomIds ? undefined : props.singleRoomId}
        visible={props.superChatStackVisible}
        onHide={props.onHideSuperChats}
        onFocusRoom={props.onFocusRoom}
        onOpenHistory={() => props.onOpenSuperChat?.()}
        onActiveCountChange={props.onSuperChatCountChange}
      />
      <SuperChatPanel
        open={props.superChatOpen}
        messages={snapshot().superChats}
        labels={props.labels}
        roomId={props.singleRoomId}
        roomGroup={props.collaborationRoomIds}
        settings={props.settings}
        onClose={() => props.onCloseSuperChat()}
        finalFocus={props.superChatFinalFocus}
      />
    </>
  )
}

type Alert = { id: number; text: string }

export function liveTransitions(
  previous: Map<string, boolean>,
  next: Record<string, boolean | null>,
  watchers: DanmakuSetup['watched'],
) {
  const changes: string[] = []
  for (const [id, label] of Object.entries(watchers)) {
    const live = next[id]
    if (typeof live !== 'boolean') continue
    const last = previous.get(id)
    if (last !== undefined && last !== live) changes.push(`${label}${live ? ' 已开播' : ' 已下播'}`)
    previous.set(id, live)
  }
  return changes
}

export function LiveAlerts(props: { watched: DanmakuSetup['watched'] }) {
  const [alerts, setAlerts] = createSignal<Alert[]>([])
  const previous = new Map<string, boolean>()
  let sequence = 0
  // Each poll is at least 30s apart, so a burst can share one expiry.
  let expiry: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(expiry))
  const watchKey = createMemo(() =>
    JSON.stringify(Object.entries(props.watched).sort(([a], [b]) => a.localeCompare(b))),
  )

  createEffect(watchKey, currentWatchKey => {
    const watchers = Object.fromEntries(JSON.parse(currentWatchKey)) as DanmakuSetup['watched']
    const ids = Object.keys(watchers)
    for (const id of previous.keys()) if (!Object.hasOwn(watchers, id)) previous.delete(id)
    if (!ids.length) return
    const lifetime = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function poll() {
      try {
        const response = await fetch(`${liveApi}statuses?rooms=${encodeURIComponent(ids.join(','))}`, {
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]),
        })
        if (!response.ok || lifetime.signal.aborted) return
        const value = await response.json()
        if (lifetime.signal.aborted) return
        const changes = liveTransitions(previous, value.states ?? {}, watchers)
        if (changes.length) {
          const additions = changes.map(text => ({ id: ++sequence, text }))
          setAlerts(existing => [...additions, ...existing].slice(0, 5))
          clearTimeout(expiry)
          expiry = setTimeout(() => setAlerts([]), 8_000)
        }
      } catch { /* A failed status request cannot establish a transition. */ }
      finally { if (!lifetime.signal.aborted) timer = setTimeout(poll, 30_000) }
    }
    void poll()
    return () => { lifetime.abort(); clearTimeout(timer) }
  })

  return (
    <div class="live-alerts" role="status" aria-live="polite">
      <For each={alerts()} keyed={alert => alert.id}>
        {alert => (
          <div>
            <span>{alert().text}</span>
            <button
              type="button"
              aria-label={`关闭${alert().text}提醒`}
              onClick={() => setAlerts(existing => existing.filter(item => item.id !== alert().id))}
            >
              <X size={14} />
            </button>
          </div>
        )}
      </For>
    </div>
  )
}
