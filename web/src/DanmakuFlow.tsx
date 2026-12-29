import { createPanelContent } from './panel-presence.ts'
import type { OwnReceipt } from './danmaku-entry.ts'
import { createEffect, createMemo, createSignal, onSettled, Show } from 'solid-js'
import { copyText } from './clipboard.ts'
import { FlowTracks, type FlowItem, type RoomLabels } from './danmaku-flow-tracks.ts'
import { Check, Copy, ExternalLink, User, X } from './icons.tsx'
import { formatGiftText, type LiveGift, type LiveMessage } from './live-danmaku.ts'
import { setupForRoom, type DanmakuSetup } from './danmaku-setup.ts'
import { timelineClock, type WallRenderer } from './danmaku-wall/types.ts'

export type { RoomLabels } from './danmaku-flow-tracks.ts'

export type FlowProps = {
  messages: LiveMessage[]
  total: number
  gifts?: LiveGift[]
  giftTotal?: number
  roomMap: RoomLabels
  filter?: string
  paused: boolean
  settings: DanmakuSetup
  skipRequest?: number
  overlay?: boolean
  allowSuperChatInline?: boolean
  ownReceipts?: ReadonlyMap<string, OwnReceipt>
  renderer?: WallRenderer
}

type FloatingTarget = {
  node: HTMLElement
  item: FlowItem
  x: number
  y: number
}

function clampPosition(
  rect: DOMRect,
  shellRect: DOMRect,
  boxWidth: number,
  boxHeight: number,
  preferAbove = true,
): { x: number; y: number } {
  const pad = 8
  const rawX = rect.left - shellRect.left
  const maxX = Math.max(pad, shellRect.width - boxWidth - pad)
  const x = Math.min(maxX, Math.max(pad, rawX))

  const aboveY = rect.top - shellRect.top - boxHeight - 6
  const belowY = rect.bottom - shellRect.top + 6
  let y = preferAbove && aboveY >= pad ? aboveY : belowY
  const maxY = Math.max(pad, shellRect.height - boxHeight - pad)
  if (y > maxY) y = Math.max(pad, aboveY)
  return { x: Math.round(x), y: Math.round(y) }
}

export function DanmakuFlow(props: FlowProps) {
  const roomId = createMemo(() =>
    props.filter ?? (!props.overlay && props.roomMap.size === 1 ? props.roomMap.keys().next().value : undefined),
  )
  const effective = createMemo(() => setupForRoom(props.settings, roomId()))
  const resetKey = createMemo(() => `${roomId() ?? ''}:${Boolean(props.allowSuperChatInline !== false && roomId() && effective().superChatInline)}`)

  return (
    <Show when={resetKey()} keyed>
      <DanmakuTracks
        messages={props.messages}
        total={props.total}
        gifts={props.gifts}
        giftTotal={props.giftTotal}
        roomMap={props.roomMap}
        filter={roomId()}
        paused={props.paused}
        settings={effective()}
        skipRequest={props.skipRequest}
        overlay={props.overlay}
        allowSuperChatInline={props.allowSuperChatInline}
        ownReceipts={props.ownReceipts}
        renderer={props.renderer}
      />
    </Show>
  )
}

function DanmakuTracks(props: FlowProps) {
  let shellEl: HTMLDivElement | undefined
  let viewport: HTMLDivElement | undefined
  let hoverBarEl: HTMLDivElement | undefined
  let inspectCardEl: HTMLDivElement | undefined
  const [tracks, setTracks] = createSignal<FlowTracks | null>(null)
  const [skipped, setSkipped] = createSignal(0)
  const [hovered, setHovered] = createSignal<FloatingTarget | null>(null)
  const [inspected, setInspected] = createSignal<FloatingTarget | null>(null)
  const hoverPanel = createPanelContent(() => inspected() ? undefined : hovered() ?? undefined)
  const details = createPanelContent(() => inspected() ?? undefined)
  const [copiedField, setCopiedField] = createSignal<'' | 'text' | 'uid'>('')
  let previousTotal: number | undefined
  let previousGiftTotal: number | undefined
  let previousSkip: number | undefined
  let hideHoverTimer: number | undefined
  let hideHoverDeadline = 0
  let copiedResetTimer: number | undefined
  let pointerOverBar = false

  const source = createMemo(() => (!props.filter && props.roomMap.size > 1 ? props.settings.source : undefined))
  const includeSuperChat = createMemo(() => props.allowSuperChatInline !== false && Boolean(props.filter && props.settings.superChatInline))
  const hasMessages = createMemo(() =>
    props.messages.some(message =>
      (!props.filter || props.filter === message.roomId)
      && (message.amount === undefined || includeSuperChat()),
    ) || (props.gifts ?? []).some(gift => !props.filter || props.filter === gift.roomId),
  )

  function cancelHoverClear() {
    window.clearTimeout(hideHoverTimer)
    hideHoverTimer = undefined
    hideHoverDeadline = 0
  }

  function releaseIfUnused(node: HTMLElement | undefined, retainedNode?: HTMLElement) {
    if (!node || node === retainedNode) return
    tracks()?.releaseNode(node)
  }

  function clearHovered() {
    cancelHoverClear()
    pointerOverBar = false
    const previous = hovered()
    if (!previous) return
    const retained = inspected()?.node
    setHovered(null)
    releaseIfUnused(previous.node, retained)
  }

  function clearInspected() {
    const previous = inspected()
    if (!previous) return
    const retained = hovered()?.node
    setInspected(null)
    setCopiedField('')
    releaseIfUnused(previous.node, retained)
  }

  function scheduleHoverClear(delayMs = 180) {
    const deadline = performance.now() + delayMs
    if (hideHoverTimer !== undefined && hideHoverDeadline <= deadline) return
    window.clearTimeout(hideHoverTimer)
    hideHoverDeadline = deadline
    hideHoverTimer = window.setTimeout(() => {
      hideHoverTimer = undefined
      hideHoverDeadline = 0
      if (!pointerOverBar) clearHovered()
    }, delayMs)
  }

  function activateHover(node: HTMLElement, item: FlowItem, rect: DOMRect) {
    if (!shellEl) return
    cancelHoverClear()
    const prev = hovered()
    if (prev && prev.node !== node) {
      const retained = inspected()?.node
      setHovered(null)
      releaseIfUnused(prev.node, retained)
    }
    tracks()?.holdNode(node)
    const pos = clampPosition(rect, shellEl.getBoundingClientRect(), 178, 32, true)
    setHovered({ node, item, x: pos.x, y: pos.y })
  }

  function openInspect(node: HTMLElement, item: FlowItem, rect: DOMRect) {
    if (!shellEl) return
    cancelHoverClear()
    pointerOverBar = false
    const prevInspected = inspected()
    const prevHovered = hovered()
    tracks()?.holdNode(node)
    const pos = clampPosition(rect, shellEl.getBoundingClientRect(), 296, 162, false)
    setCopiedField('')
    setInspected({ node, item, x: pos.x, y: pos.y })
    if (prevHovered) setHovered(null)
    releaseIfUnused(prevInspected?.node, node)
    releaseIfUnused(prevHovered?.node, node)
  }

  async function triggerCopy(kind: 'text' | 'uid', value: string) {
    if (await copyText(value)) {
      setCopiedField(kind)
      window.clearTimeout(copiedResetTimer)
      copiedResetTimer = window.setTimeout(() => setCopiedField(''), 1500)
    }
  }

  onSettled(() => {
    if (!viewport) return
    const manager = new FlowTracks(viewport, count => setSkipped(previous => previous + count), {
      interactiveNodes: !props.overlay,
      onNodeRemoved: node => {
        if (hovered()?.node === node) {
          cancelHoverClear()
          pointerOverBar = false
          setHovered(null)
        }
        if (inspected()?.node === node) setInspected(null)
      },
    })
    setTracks(manager)

    let moveRaf = 0
    let lastClientX = 0
    let lastClientY = 0

    const inspectPointer = () => {
      moveRaf = 0
      if (!shellEl || inspected()) return
      if (pointerOverBar && hoverBarEl) {
        const barRect = hoverBarEl.getBoundingClientRect()
        if (
          lastClientX < barRect.left || lastClientX > barRect.right
          || lastClientY < barRect.top || lastClientY > barRect.bottom
        ) {
          pointerOverBar = false
        }
      }
      const shellRect = shellEl.getBoundingClientRect()
      if (
        lastClientX < shellRect.left || lastClientX > shellRect.right
        || lastClientY < shellRect.top || lastClientY > shellRect.bottom
      ) {
        pointerOverBar = false
        if (hovered()) scheduleHoverClear(120)
        return
      }
      if (pointerOverBar) return
      const hit = manager.hitTest(lastClientX, lastClientY)
      if (hit) {
        if (hovered()?.node === hit.node) {
          cancelHoverClear()
        } else {
          activateHover(hit.node, hit.item, hit.rect)
        }
      } else if (hovered()) {
        scheduleHoverClear(180)
      }
    }

    const onWindowPointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || event.buttons !== 0) return
      lastClientX = event.clientX
      lastClientY = event.clientY
      if (!moveRaf) moveRaf = window.requestAnimationFrame(inspectPointer)
    }

    const onWindowPointerDown = (event: PointerEvent) => {
      const current = inspected()
      if (!current) return
      const target = event.target as Node | null
      if (target && (inspectCardEl?.contains(target) || hoverBarEl?.contains(target) || current.node.contains(target))) return
      clearInspected()
    }

    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && inspected()) {
        event.preventDefault()
        event.stopPropagation()
        clearInspected()
      }
    }

    if (props.overlay) {
      window.addEventListener('pointermove', onWindowPointerMove, { passive: true })
    }
    window.addEventListener('pointerdown', onWindowPointerDown, true)
    window.addEventListener('keydown', onWindowKeyDown, true)

    return () => {
      if (moveRaf) window.cancelAnimationFrame(moveRaf)
      cancelHoverClear()
      pointerOverBar = false
      window.clearTimeout(copiedResetTimer)
      if (props.overlay) {
        window.removeEventListener('pointermove', onWindowPointerMove)
      }
      window.removeEventListener('pointerdown', onWindowPointerDown, true)
      window.removeEventListener('keydown', onWindowKeyDown, true)
      setHovered(null)
      setInspected(null)
      manager.dispose()
      setTracks(null)
    }
  })

  createEffect(
    () => ({ manager: tracks(), settings: props.settings, source: source() }),
    ({ manager, settings, source: nextSource }) => {
      manager?.configure(settings, nextSource)
    },
  )

  createEffect(
    () => ({ manager: tracks(), paused: props.paused }),
    ({ manager, paused }) => {
      manager?.setPaused(paused)
    },
  )

  createEffect(
    () => ({ manager: tracks(), ownReceipts: props.ownReceipts }),
    ({ manager, ownReceipts }) => {
      manager?.markOwn(ownReceipts)
    },
  )

  createEffect(
    () => ({ manager: tracks(), skipRequest: props.skipRequest ?? 0, skipCount: props.settings.skip }),
    ({ manager, skipRequest, skipCount }) => {
      if (!manager) return
      if (previousSkip !== undefined && previousSkip !== skipRequest) manager.skip(skipCount)
      previousSkip = skipRequest
    },
  )

  createEffect(
    () => ({
      manager: tracks(),
      messages: props.messages,
      total: props.total,
      roomMap: props.roomMap,
      filter: props.filter,
      includeSuperChat: includeSuperChat(),
    }),
    ({
      manager,
      messages,
      total,
      roomMap,
      filter,
      includeSuperChat: allowSuperChat,
    }) => {
      if (!manager) return
      const lastTotal = previousTotal
      const received = total - (lastTotal ?? 0)
      previousTotal = total
      if (received <= 0) return
      const matching = messages.slice(0, received).filter(message =>
        (!filter || filter === message.roomId)
        && (message.amount === undefined || allowSuperChat),
      )
      const receipts = props.ownReceipts
      const items = (lastTotal === undefined ? matching.slice(0, 24) : matching).reverse().flatMap(message => {
        const room = roomMap.get(message.roomId)
        const receipt = message.messageId ? receipts?.get(`${message.roomId}:${message.messageId}`) : undefined
        const live = props.overlay && lastTotal !== undefined
        return room ? [{ message, room, count: 1, showEmotes: Boolean(filter), own: !!receipt, live, entry: live ? receipt : undefined }] : []
      })
      manager.add(items, lastTotal === undefined ? 0 : Math.max(0, received - messages.length))
    },
  )

  createEffect(
    () => ({
      manager: tracks(),
      gifts: props.gifts ?? [],
      giftTotal: props.giftTotal ?? 0,
      roomMap: props.roomMap,
      filter: props.filter,
    }),
    ({ manager, gifts, giftTotal, roomMap, filter }) => {
      if (!manager) return
      const lastTotal = previousGiftTotal
      const received = giftTotal - (lastTotal ?? 0)
      previousGiftTotal = giftTotal
      if (received <= 0) return
      const matching = gifts.slice(0, received).filter(gift => !filter || filter === gift.roomId)
      const items = (lastTotal === undefined ? matching.slice(0, 12) : matching).reverse().flatMap(gift => {
        const room = roomMap.get(gift.roomId)
        if (!room) return []
        const message: LiveMessage = {
          id: gift.id,
          roomId: gift.roomId,
          text: formatGiftText(gift),
          occurredAt: gift.occurredAt,
          ...(gift.sender ? { sender: gift.sender } : {}),
          ...(gift.senderUid ? { senderUid: gift.senderUid } : {}),
        }
        return [{ message, gift, room, count: 1, showEmotes: false }]
      })
      manager.add(items, lastTotal === undefined ? 0 : Math.max(0, received - gifts.length))
    },
  )

  function handleFlowPointerMove(event: PointerEvent) {
    if (props.overlay || event.pointerType === 'touch' || inspected()) return
    const flight = (event.target as HTMLElement | null)?.closest<HTMLElement>('.danmaku-flight')
    if (!flight) {
      if (hovered() && !pointerOverBar) scheduleHoverClear(160)
      return
    }
    const item = tracks()?.getActiveItem(flight)
    if (!item) return
    if (hovered()?.node === flight) {
      cancelHoverClear()
    } else {
      activateHover(flight, item, flight.getBoundingClientRect())
    }
  }

  function handleFlowClick(event: MouseEvent) {
    if (props.overlay) return
    const flight = (event.target as HTMLElement | null)?.closest<HTMLElement>('.danmaku-flight')
    if (!flight) return
    const item = tracks()?.getActiveItem(flight)
    if (!item) return
    event.stopPropagation()
    openInspect(flight, item, flight.getBoundingClientRect())
  }

  return (
    <div
      ref={el => { shellEl = el }}
      class={props.overlay ? 'danmaku-flow-shell danmaku-flow-overlay' : 'danmaku-flow-shell'}
      data-renderer={props.renderer}
      onPointerLeave={() => {
        if (!props.overlay && hovered()) {
          pointerOverBar = false
          scheduleHoverClear(80)
        }
      }}
    >
      <div
        class="danmaku-flow"
        ref={el => { viewport = el }}
        role="region"
        aria-label="滚动弹幕"
        data-outline={props.settings.outline}
        style={{
          opacity: String(props.settings.opacity / 100),
          'clip-path': props.settings.area === 100 ? undefined : `inset(0 0 ${100 - props.settings.area}% 0)`,
        }}
        onPointerOver={handleFlowPointerMove}
        onPointerMove={handleFlowPointerMove}
        onPointerLeave={() => {
          if (!props.overlay && !pointerOverBar) scheduleHoverClear(180)
        }}
        onClick={handleFlowClick}
      />

      <Show when={hoverPanel.value()}>
        {target => (
          <div
            ref={el => { hoverBarEl = el }}
            class="danmaku-hover-bar" data-dd-panel={hoverPanel.phase()} inert={hoverPanel.leaving()}
            data-testid="danmaku-hover-bar"
            style={{ left: `${target().x}px`, top: `${target().y}px` }}
            onPointerEnter={() => {
              pointerOverBar = true
              cancelHoverClear()
            }}
            onPointerLeave={event => {
              pointerOverBar = false
              const related = event.relatedTarget as Node | null
              const activeNode = hovered()?.node
              if (related && activeNode?.contains(related)) {
                cancelHoverClear()
                return
              }
              scheduleHoverClear(120)
            }}
          >
            <button
              type="button"
              class={['danmaku-hover-btn', { 'is-copied': copiedField() === 'text' }]}
              aria-label={`复制弹幕：${target().item.message.text}`}
              onClick={event => {
                event.stopPropagation()
                void triggerCopy('text', target().item.message.text)
              }}
            >
              <Show when={copiedField() === 'text'} fallback={<Copy size={11} aria-hidden="true" />}>
                <Check size={11} aria-hidden="true" />
              </Show>
              <span>{copiedField() === 'text' ? '已复制' : '复制弹幕'}</span>
            </button>
            <button
              type="button"
              class="danmaku-hover-btn"
              aria-label={target().item.message.senderUid ? `查看发送者 UID ${target().item.message.senderUid}` : '查看弹幕详情与 UID'}
              onClick={event => {
                event.stopPropagation()
                pointerOverBar = false
                openInspect(target().node, target().item, target().node.getBoundingClientRect())
              }}
            >
              <User size={11} aria-hidden="true" />
              <span>{target().item.message.senderUid ? `UID ${target().item.message.senderUid}` : '查看 UID'}</span>
            </button>
          </div>
        )}
      </Show>

      <Show when={details.value()}>
        {target => {
          const msg = () => target().item.message
          const room = () => target().item.room
          return (
            <div
              ref={el => { inspectCardEl = el }}
              class="danmaku-inspect-card" data-dd-panel={details.phase()} inert={details.leaving()}
              role="dialog"
              aria-label="弹幕详情"
              data-testid="danmaku-inspect-card"
              style={{ left: `${target().x}px`, top: `${target().y}px` }}
              onClick={event => event.stopPropagation()}
            >
              <div class="danmaku-inspect-head">
                <span class="danmaku-inspect-room dd-room-label" style={{ '--dd-room-color': room().color }}>{room().name}</span>
                <time>{timelineClock.format(msg().occurredAt)}</time>
                <button
                  type="button"
                  class="icon-button"
                  aria-label="关闭弹幕详情"
                  onClick={() => clearInspected()}
                >
                  <X size={13} />
                </button>
              </div>
              <p class="danmaku-inspect-text">{msg().text}</p>
              <div class="danmaku-inspect-sender-row">
                <Show when={msg().sender}>
                  {sender => <strong>{sender()}</strong>}
                </Show>
                <Show when={msg().medal}>
                  {medal => <span class="danmaku-flight-medal">{medal().name} {medal().level}</span>}
                </Show>
                <Show
                  when={msg().senderUid}
                  fallback={<span class="danmaku-inspect-uid is-muted">UID 未返回（游客连接下 B 站隐藏）</span>}
                >
                  {uid => <span class="danmaku-inspect-uid" data-testid="danmaku-inspect-uid">UID {uid()}</span>}
                </Show>
              </div>
              <div class="danmaku-inspect-actions">
                <button
                  type="button"
                  class={['quiet-button compact-btn', { 'is-copied': copiedField() === 'text' }]}
                  onClick={() => void triggerCopy('text', msg().text)}
                >
                  <Show when={copiedField() === 'text'} fallback={<Copy size={11} aria-hidden="true" />}>
                    <Check size={11} aria-hidden="true" />
                  </Show>
                  {copiedField() === 'text' ? '已复制弹幕' : '复制弹幕'}
                </button>
                <Show when={msg().senderUid}>
                  {uid => (
                    <>
                      <button
                        type="button"
                        class={['quiet-button compact-btn', { 'is-copied': copiedField() === 'uid' }]}
                        onClick={() => void triggerCopy('uid', uid())}
                      >
                        <Show when={copiedField() === 'uid'} fallback={<Copy size={11} aria-hidden="true" />}>
                          <Check size={11} aria-hidden="true" />
                        </Show>
                        {copiedField() === 'uid' ? '已复制 UID' : '复制 UID'}
                      </button>
                      <a
                        class="quiet-button compact-btn"
                        href={`https://space.bilibili.com/${uid()}`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <ExternalLink size={11} aria-hidden="true" />主页
                      </a>
                    </>
                  )}
                </Show>
              </div>
            </div>
          )
        }}
      </Show>

      <Show when={!props.overlay && !hasMessages()}>
        <div class="danmaku-flow-empty">
          <p>等待{props.filter ? '此房间' : '直播间'}的弹幕</p>
          <Show when={!props.filter && props.roomMap.size === 0}>
            <small>点击右上角「接入 16 个在播房间」或从「自选房间」输入房号开始接收</small>
          </Show>
        </div>
      </Show>
      <div class="danmaku-flow-overflow" data-overload-notice="" hidden />
      <Show when={skipped() > 0}>
        <div class="danmaku-flow-overflow">已跳过 {skipped()} 条待播弹幕</div>
      </Show>
    </div>
  )
}
