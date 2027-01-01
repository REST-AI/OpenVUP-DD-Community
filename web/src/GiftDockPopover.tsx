import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import {
  Check,
  ChevronDown,
  ExternalLink,
  Flower,
  Heart,
  Lock,
  Mic,
  Minus,
  Package,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from './icons.tsx'
import type {
  CommerceGiftItem,
  GiftGlyphKind,
  GiftOrderReceipt,
  SendGiftRequest,
} from './commerce-types.ts'
import {
  BILI_OFFICIAL_ORDER_URL,
  canSendGift,
  createClientRequestId,
  fetchGiftContext,
  formatCommerceRoomLabel,
  isCommerceSessionCurrent,
  openCommerceSession,
  queryGiftOrderStatus,
  submitGiftOrder,
  validateGiftSelection,
} from './commerce-client.ts'
import { giftOrders } from './commerce-orders.ts'
import { useCommerceContext, type CommercePanelProps } from './use-commerce-context.ts'
import {
  buildGiftPanelTabs,
  filterAndSortGifts,
  formatCnyAmount,
  formatGiftArmedCta,
  formatGiftCardPrice,
  formatGiftSendCta,
  formatGiftStageSubtitle,
  formatShortExpiry,
  giftTotalBatteries,
  HIGH_VALUE_ARM_EXPIRE_MS,
  HIGH_VALUE_ARM_LOCK_MS,
  nextGiftSortMode,
  requiresHighValueGuard,
  type GiftSortMode,
} from './gift-panel-model.ts'

function quantityCap(gift: CommerceGiftItem) {
  return Math.min(gift.maxQuantity ?? Infinity, gift.category === 'bag' ? gift.bagStock ?? 0 : Infinity)
}

function allowedPresets(gift: CommerceGiftItem) {
  const cap = quantityCap(gift)
  return (gift.quickQuantities ?? []).filter(q => q > 0 && q <= cap).sort((a, b) => a - b)
}

function defaultQuantity(gift?: CommerceGiftItem) {
  return gift?.allowCustomQuantity === false ? allowedPresets(gift)[0] ?? 1 : 1
}

function GiftGlyph(props: { kind: GiftGlyphKind; size?: number }) {
  const s = () => props.size ?? 22
  return (
    <Show
      when={props.kind === 'box'}
      fallback={
        <Show
          when={props.kind === 'heart'}
          fallback={
            <Show
              when={props.kind === 'mic'}
              fallback={
                <Show
                  when={props.kind === 'spark'}
                  fallback={<Flower size={s()} strokeWidth={1.7} aria-hidden="true" />}
                >
                  <Sparkles size={s()} strokeWidth={1.7} aria-hidden="true" />
                </Show>
              }
            >
              <Mic size={s()} strokeWidth={1.7} aria-hidden="true" />
            </Show>
          }
        >
          <Heart size={s()} strokeWidth={1.7} aria-hidden="true" />
        </Show>
      }
    >
      <Package size={s()} strokeWidth={1.7} aria-hidden="true" />
    </Show>
  )
}

export function GiftDockPopover(props: CommercePanelProps) {
  const session = openCommerceSession()
  const demo = session.mode === 'demo'
  const canSend = canSendGift(session)
  const canQuery = demo || Boolean(session.bridge?.queryGiftOrder)

  const [tab, setTab] = createSignal('all')
  const [sortMode, setSortMode] = createSignal<GiftSortMode>('rank')
  const [searching, setSearching] = createSignal(false)
  const [search, setSearch] = createSignal('')
  const [selectedGiftId, setSelectedGiftId] = createSignal<string | null>(null)
  const [qtyInput, setQtyInput] = createSignal('1')
  const quantity = createMemo(() => {
    const raw = qtyInput()
    return /^[1-9][0-9]*$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : 0
  })
  function setQuantity(value: number) {
    setQtyInput(String(value))
  }
  const [roomMenuOpen, setRoomMenuOpen] = createSignal(false)
  const [nowMs, setNowMs] = createSignal(Date.now())

  // Liquid emergence & staggered reveal states
  const [entered, setEntered] = createSignal(false)
  const [sweeping, setSweeping] = createSignal(false)
  const [justLoaded, setJustLoaded] = createSignal(false)

  // Tiered in-place slip-guard & concise send feedback states
  const [armedFor, setArmedFor] = createSignal<{ gift: CommerceGiftItem; qty: number; since: number } | null>(null)
  const armed = () => {
    const snap = armedFor()
    return Boolean(snap && !loading() && snap.gift === selectedGift() && snap.qty === quantity())
  }
  const [armLock, setArmLock] = createSignal(false)
  const [sentPulse, setSentPulse] = createSignal(false)
  const [sendError, setSendError] = createSignal<string | null>(null)
  const [expiredBatch, setExpiredBatch] = createSignal<CommerceGiftItem | null>(null)
  const [watchedOrder, setWatchedOrder] = createSignal<GiftOrderReceipt | null>(null)
  const [orderBusy, setOrderBusy] = createSignal(false)

  let rootRef: HTMLElement | undefined
  let targetWrapRef: HTMLDivElement | undefined
  let targetBtnRef: HTMLButtonElement | undefined
  let searchInputRef: HTMLInputElement | undefined
  let scrollRef: HTMLDivElement | undefined
  let armExpireTimer: ReturnType<typeof setTimeout> | undefined
  let armLockTimer: ReturnType<typeof setTimeout> | undefined
  let sentTimer: ReturnType<typeof setTimeout> | undefined
  let revealTimer: ReturnType<typeof setTimeout> | undefined
  let sweepTimer: ReturnType<typeof setTimeout> | undefined

  function clearArmed() {
    setArmedFor(null)
    setArmLock(false)
    clearTimeout(armExpireTimer)
    clearTimeout(armLockTimer)
  }

  onCleanup(() => {
    clearArmed()
    clearTimeout(sentTimer)
    clearTimeout(revealTimer)
    clearTimeout(sweepTimer)
  })

  // Periodic clock for live bag expiry labels
  const clockTimer = setInterval(() => setNowMs(Date.now()), 30_000)
  onCleanup(() => clearInterval(clockTimer))

  // Compute origin from right-side gift toggle button for right->left liquid emergence
  function syncLiquidOrigin() {
    const btn = props.anchorButtonRef?.()
    if (!rootRef || !btn) return
    const pRect = rootRef.getBoundingClientRect()
    const bRect = btn.getBoundingClientRect()
    if (!pRect.width || !bRect.width) return
    const btnCx = bRect.left + bRect.width / 2
    const btnCy = bRect.top + bRect.height / 2
    const popCx = pRect.left + pRect.width / 2
    const relX = Math.max(0, Math.min(100, ((btnCx - pRect.left) / pRect.width) * 100))
    const dx = Math.round((btnCx - popCx) * 0.42)
    const dy = Math.round((btnCy - pRect.bottom) + 16)
    rootRef.style.setProperty('--gp-origin-x', `${relX.toFixed(1)}%`)
    rootRef.style.setProperty('--gp-origin-y', '100%')
    rootRef.style.setProperty('--gp-from-x', `${dx}px`)
    rootRef.style.setProperty('--gp-from-y', `${dy}px`)
  }

  createEffect(() => true, () => {
    syncLiquidOrigin()
    setSweeping(true)
    const raf1 = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        setEntered(true)
      })
    })
    sweepTimer = setTimeout(() => setSweeping(false), 450)
    return () => cancelAnimationFrame(raf1)
  })

  const { roomPresent, loading, loadError, refresh, data: activeContext } = useCommerceContext(
    props,
    session,
    fetchGiftContext,
    () => {
      clearArmed()
      setSelectedGiftId(null)
      setSentPulse(false)
      setSendError(null)
      setExpiredBatch(null)
      setTab('all')
    },
    data => {
      clearArmed()
      if (data.pendingOrder) giftOrders.restore(session.mode, data.pendingOrder)
      // Trigger one-shot staggered reveal when fresh room items arrive
      clearTimeout(revealTimer)
      setJustLoaded(true)
      revealTimer = setTimeout(() => setJustLoaded(false), 460)
      // Clear selection if selected item vanished after refresh
      const sel = selectedGiftId()
      if (sel && !data.items.some(i => i.id === sel)) {
        setSelectedGiftId(null)
        clearArmed()
      }
    },
  )

  const items = createMemo(() => activeContext()?.items ?? [])
  const tabs = createMemo(() => buildGiftPanelTabs(items()))

  // Keep active tab valid when catalog tabs change
  createEffect(tabs, validTabs => {
    if (!validTabs.some(t => t.id === tab())) {
      setTab('all')
    }
  })

  // Watch order journal for current account x room
  let lastOrderKey = ''
  createEffect(
    () => ({ uid: props.account.uid, roomId: props.targetRoomId }),
    ({ uid, roomId }) => {
      setWatchedOrder(null)
      setOrderBusy(false)
      lastOrderKey = ''
      if (!uid || !roomId) return
      return giftOrders.watch(session.mode, uid, roomId, (order, busy) => {
        setOrderBusy(busy)
        setWatchedOrder(order)
        if (!busy && order) {
          const sig = `${order.clientRequestId}:${order.status}:${order.updatedAt}`
          if (sig === lastOrderKey) return
          lastOrderKey = sig
          if (order.status === 'confirmed') {
            setSendError(null)
            setSentPulse(selectedGiftId() === order.giftId)
            clearTimeout(sentTimer)
            sentTimer = setTimeout(() => setSentPulse(false), 1200)
            refresh()
          } else if (order.status === 'rejected') {
            setSendError(order.message || '赠送未成功')
            refresh()
          }
        }
      })
    },
  )

  const filteredItems = createMemo(() =>
    filterAndSortGifts(items(), { tab: tab(), search: search(), sort: sortMode() }),
  )

  const selectedGift = createMemo(() => {
    const id = selectedGiftId()
    if (!id) return undefined
    return items().find(i => i.id === id)
  })

  // Bag expiry timer for currently selected gift
  createEffect(selectedGift, gift => {
    setExpiredBatch(null)
    if (!gift?.bagExpiresAt) return
    const expires = gift.bagExpiresAt
    let timer: ReturnType<typeof setTimeout>
    const check = () => {
      const ms = expires - Date.now()
      if (ms <= 0) setExpiredBatch(gift)
      else timer = setTimeout(check, Math.min(ms, 2_147_483_647))
    }
    check()
    return () => clearTimeout(timer)
  })

  // Do not silently replace an unfinished or out-of-range quantity on refresh.
  createEffect(selectedGift, gift => {
    if (!gift) return
    if (gift.allowCustomQuantity === false && !allowedPresets(gift).includes(quantity())) {
      setQuantity(defaultQuantity(gift))
    }
  })

  // Lazy-load icons only for visible + nearby cards (preserves PR #170 perf optimization)
  const nearby = new WeakMap<Element, () => void>()
  let observer: IntersectionObserver | undefined
  createEffect(() => true, () => {
    if (typeof IntersectionObserver !== 'function') return
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        nearby.get(entry.target)?.()
      }
    }, { root: scrollRef, rootMargin: '120px' })
    return () => observer?.disconnect()
  })
  function watchCard(el: HTMLDivElement, reveal: () => void) {
    if (!observer) {
      reveal()
      return
    }
    nearby.set(el, reveal)
    observer.observe(el)
  }

  const pendingOrder = createMemo<GiftOrderReceipt | null>(() => {
    const order = watchedOrder()
    return order && (order.status === 'uncertain' || order.status === 'broadcast_delayed') ? order : null
  })

  // If a pending order is restored or survives reopen, auto-open its gift card when present
  createEffect(
    () => ({ pending: pendingOrder(), list: items() }),
    ({ pending, list }) => {
      if (!pending || selectedGiftId()) return
      if (list.some(i => i.id === pending.giftId)) {
        setSelectedGiftId(pending.giftId)
      }
    },
  )

  const submitting = createMemo(() => orderBusy())

  const validation = createMemo(() => {
    const gift = selectedGift()
    if (!gift) return { ok: false as const, short: '', maxAllowedQty: 1 }
    const ctx = activeContext()
    if (loading() || !ctx || ctx.error) {
      return { ok: false as const, short: loadError() ? '暂不可送' : '读取中…', maxAllowedQty: 1 }
    }
    if (ctx.sendDisabledReason || !canSend) {
      return { ok: false as const, short: '暂不可送', maxAllowedQty: 1 }
    }
    if (!quantity() || quantity() > quantityCap(gift)) {
      return { ok: false as const, short: '请检查数量', maxAllowedQty: quantityCap(gift) }
    }
    if (expiredBatch() === gift) {
      return { ok: false as const, short: '已过期', maxAllowedQty: 1 }
    }
    const res = validateGiftSelection({
      account: props.account,
      roomPresent: roomPresent(),
      roomRemovedAfterLock: props.targetRemoved,
      gift,
      quantity: quantity(),
      balance: ctx.balance ?? null,
      balanceUnit: ctx.balanceUnit,
    })
    if (res.ok) return { ok: true as const, short: '', maxAllowedQty: res.maxAllowedQty }
    const short = res.reason.includes('余额')
      ? '余额不足'
      : res.reason.includes('库存')
        ? `最多 ${res.maxAllowedQty}`
        : res.reason.includes('登录')
          ? '请先登录'
          : '暂不可送'
    return { ok: false as const, short, maxAllowedQty: res.maxAllowedQty }
  })

  const totalBatteries = createMemo(() => {
    const g = selectedGift()
    return g ? giftTotalBatteries(g, quantity()) : 0
  })

  // Close room picker automatically if room list changes (e.g. a room is removed)
  createEffect(
    () => props.rooms.map(r => r.biliId).join(','),
    () => {
      if (roomMenuOpen()) setRoomMenuOpen(false)
    },
  )

  // Outside click closes room picker
  const handleOutsidePointer = (event: PointerEvent) => {
    if (!roomMenuOpen()) return
    const target = event.target as Node | null
    if (targetWrapRef && target && !targetWrapRef.contains(target)) {
      setRoomMenuOpen(false)
    }
  }
  window.addEventListener('pointerdown', handleOutsidePointer, true)
  onCleanup(() => window.removeEventListener('pointerdown', handleOutsidePointer, true))

  // Layered Escape exit: armed -> roomMenu -> search -> deselect right stage -> close popover
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ') && event.target instanceof Element
      && event.target.closest('.gp-cta')) event.preventDefault()
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
    if (armed()) {
      event.preventDefault()
      event.stopPropagation()
      clearArmed()
      return
    }
    if (roomMenuOpen()) {
      event.preventDefault()
      event.stopPropagation()
      setRoomMenuOpen(false)
      targetBtnRef?.focus()
      return
    }
    if (searching()) {
      event.preventDefault()
      event.stopPropagation()
      setSearching(false)
      setSearch('')
      return
    }
    if (selectedGiftId()) {
      event.preventDefault()
      event.stopPropagation()
      setSelectedGiftId(null)
      setSendError(null)
      setSentPulse(false)
      rootRef?.focus()
      return
    }
  }
  window.addEventListener('keydown', handleKeyDown, true)
  onCleanup(() => window.removeEventListener('keydown', handleKeyDown, true))

  function chooseGift(id: string) {
    if (submitting() || pendingOrder()) return
    clearArmed()
    setSendError(null)
    setSentPulse(false)
    if (selectedGiftId() === id) {
      setSelectedGiftId(null)
      return
    }
    const item = items().find(i => i.id === id)
    if (!item) return
    setSelectedGiftId(id)
    setQuantity(defaultQuantity(item))
  }

  function stepQty(direction: 1 | -1) {
    const gift = selectedGift()
    if (!gift) return
    clearArmed()
    setSendError(null)
    setSentPulse(false)
    if (gift.allowCustomQuantity === false) {
      const presets = allowedPresets(gift)
      const idx = presets.indexOf(quantity())
      const next = presets[idx + direction]
      if (next !== undefined) setQuantity(next)
      return
    }
    const cap = quantityCap(gift)
    setQuantity(Math.max(1, Math.min(cap, quantity() + direction)))
  }

  async function executeSend() {
    const gift = selectedGift()
    const ctx = activeContext()
    if (!gift || !ctx || !props.targetRoomId || submitting()) return
    if (!isCommerceSessionCurrent(session)) {
      setSendError('连接已变化，请重开面板')
      return
    }
    clearArmed()
    setSendError(null)
    const qty = quantity()
    const roomName = ctx.anchorName
      ?? props.rooms.find(r => r.biliId === props.targetRoomId)?.name
      ?? formatCommerceRoomLabel(props.rooms, props.targetRoomId)

    const req: SendGiftRequest = {
      clientRequestId: createClientRequestId('gift'),
      roomId: props.targetRoomId,
      accountUid: props.account.uid,
      giftId: gift.id,
      quantity: qty,
      expectedUnitPrice: gift.unitPrice,
      quoteVersion: gift.quoteVersion,
      bagBatchId: gift.bagBatchId,
    }

    const uncertainFallback: GiftOrderReceipt = {
      orderId: req.clientRequestId,
      clientRequestId: req.clientRequestId,
      roomId: req.roomId,
      roomName,
      accountUid: req.accountUid,
      giftId: gift.id,
      giftName: gift.name,
      platformGiftId: gift.platformGiftId,
      canonicalRoomId: ctx.canonicalRoomId,
      anchorUid: ctx.anchorUid,
      bagBatchId: gift.bagBatchId,
      category: gift.category,
      quantity: qty,
      actualCost: giftTotalBatteries(gift, qty),
      unitLabel: gift.unitLabel,
      isBag: gift.category === 'bag',
      status: 'uncertain',
      message: '超时未确认',
      officialCheckUrl: demo ? undefined : BILI_OFFICIAL_ORDER_URL,
      updatedAt: Date.now(),
    }

    try {
      await giftOrders.run(session.mode, 'submit', uncertainFallback, () =>
        submitGiftOrder(req, { roomName, gift }, session))
    } catch {
      setSendError('无法发送，请稍后重试')
    }
  }

  function handleSendClick(event: MouseEvent) {
    if (!event.isTrusted || event.detail > 1) return
    const gift = selectedGift()
    if (!gift || !validation().ok || submitting() || pendingOrder()) return
    const qty = quantity()
    if (!requiresHighValueGuard(gift, qty)) {
      void executeSend()
      return
    }
    if (!armed()) {
      setArmedFor({ gift, qty, since: performance.now() })
      setArmLock(true)
      clearTimeout(armLockTimer)
      armLockTimer = setTimeout(() => setArmLock(false), HIGH_VALUE_ARM_LOCK_MS)
      clearTimeout(armExpireTimer)
      armExpireTimer = setTimeout(() => clearArmed(), HIGH_VALUE_ARM_EXPIRE_MS)
    } else if (!armLock()) {
      const elapsed = performance.now() - armedFor()!.since
      if (elapsed >= HIGH_VALUE_ARM_EXPIRE_MS) clearArmed()
      else if (elapsed >= HIGH_VALUE_ARM_LOCK_MS) void executeSend()
    }
  }

  async function checkPendingOrder() {
    const order = pendingOrder()
    if (!order || submitting() || !canQuery) return
    try {
      await giftOrders.run(session.mode, 'query', order, () =>
        queryGiftOrderStatus(order.orderId, order.roomId, order.accountUid, session))
    } catch {
      setSendError('查询失败，请核对账单')
    }
  }

  // Target room display
  const targetRoom = createMemo(() => props.rooms.find(r => r.biliId === props.targetRoomId))
  const duplicateNames = createMemo(() => {
    const counts = new Map<string, number>()
    for (const r of props.rooms) counts.set(r.name, (counts.get(r.name) ?? 0) + 1)
    return counts
  })
  const targetName = createMemo(() => {
    const r = targetRoom()
    if (r?.live === false) return '已下播'
    if (props.targetRemoved || !props.targetRoomId) return '选择直播间'
    return activeContext()?.anchorName ?? r?.name ?? formatCommerceRoomLabel(props.rooms, props.targetRoomId)
  })
  const targetDuplicateId = createMemo(() => {
    const r = targetRoom()
    if (r?.live === false || props.targetRemoved || !props.targetRoomId) return null
    const name = targetName()
    return (duplicateNames().get(name) ?? 0) > 1 ? props.targetRoomId : null
  })
  const isFollowing = createMemo(() => props.followFocus !== false && !props.targetRemoved)
  const isManuallyLocked = createMemo(() => !isFollowing() && !props.targetRemoved && Boolean(props.targetRoomId))
  const targetTitle = createMemo(() => {
    const base = targetDuplicateId() ? `${targetName()} #${targetDuplicateId()}` : targetName()
    return `${base} · ${isManuallyLocked() ? '已手动固定（点击换房）' : '跟随焦点（点击换房）'}`
  })
  const canOpenRoomMenu = createMemo(() => props.rooms.length > 0)
  const initialLoad = createMemo(() => loading() && !activeContext())
  const openOfficial = session.bridge?.openOfficialOrders

  function orderSummary(order: GiftOrderReceipt) {
    return order.isBag
      ? `背包 ×${order.quantity}`
      : `×${order.quantity} · ${order.actualCost}${order.unitLabel}`
  }

  function renderTimeoutStrip(extraClass?: string) {
    const order = pendingOrder()
    if (!order) return null
    return (
      <div class={['gp-timeout-strip', extraClass]} data-testid="gift-timeout-strip" data-receipt-status={order.status} role="status">
        <div class="gp-timeout-meta">
          <span class="gp-timeout-label">{order.status === 'broadcast_delayed' ? '等待上屏确认' : '超时未确认'}</span>
          <Show when={extraClass === 'is-shelf-footer'}>
            <div class="gp-stage-sub mono">{order.giftName} {orderSummary(order)}</div>
          </Show>
        </div>
        <div class="gp-timeout-btns">
          <Show when={canQuery}>
            <button
              type="button"
              class="gp-mini-btn"
              data-testid="gift-check-status"
              disabled={submitting()}
              onClick={() => void checkPendingOrder()}
            >
              查状态
            </button>
          </Show>
          <Show
            when={openOfficial}
            fallback={
              <Show when={order.officialCheckUrl}>
                {url => (
                  <a
                    class="gp-mini-btn"
                    href={url()}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="gift-official-link"
                  >
                    账单 <ExternalLink size={10.5} strokeWidth={2} />
                  </a>
                )}
              </Show>
            }
          >
            {open => (
              <button
                type="button"
                class="gp-mini-btn"
                data-testid="gift-official-link"
                onClick={() => void open()().catch(() => {})}
              >
                账单 <ExternalLink size={10.5} strokeWidth={2} />
              </button>
            )}
          </Show>
        </div>
      </div>
    )
  }

  const balanceNum = createMemo(() => activeContext()?.balance ?? null)
  const balanceTitle = createMemo(() => {
    const b = balanceNum()
    if (b === null) return props.account.signedIn ? '余额' : '未登录'
    const rate = activeContext()?.balanceCnyRate
    const cny = rate ? `（${formatCnyAmount(Number((b * rate).toFixed(2)))}）` : ''
    return `${demo ? '模拟余额' : '余额'} ${b.toLocaleString('zh-CN')} ${activeContext()?.balanceUnit ?? '电池'}${cny}`
  })

  const sortTitle = createMemo(() => {
    const m = sortMode()
    if (m === 'rank') return '默认顺序（点击按价格升序）'
    if (m === 'asc') return '价格低到高（点击切换高到低）'
    return '价格高到低（点击恢复默认顺序）'
  })

  const hasSelection = createMemo(() => {
    const order = pendingOrder()
    const gift = selectedGift()
    return Boolean(gift && !initialLoad() && (!order || order.giftId === gift.id))
  })

  return (
    <section
      ref={el => { rootRef = el }}
      tabindex={-1}
      class={[
        'composer-popover commerce-popover gift-dock-popover gift-panel-v2',
        entered() ? 'is-entered' : 'is-pre-enter',
        {
          'is-sweeping': sweeping(),
          'is-switch-left': props.enterDirection === 'left',
          'is-switch-right': props.enterDirection === 'right',
          'has-selection': hasSelection(),
          'tier-mid': totalBatteries() >= 1000 && totalBatteries() < 10000,
          'tier-high': totalBatteries() >= 10000,
        },
      ]}
      data-step={pendingOrder() ? 'receipt' : 'select'}
      role="region"
      aria-label="直播间礼物与背包"
      data-testid="gift-dock-popover"
    >
      <Show when={sweeping()}>
        <span class="gp-liquid-sheen" aria-hidden="true" />
      </Show>
      <span class="gp-prism-glint" aria-hidden="true" />

      {/* Top Header: DD blue gradient `to` + target pill + borderless balance/refresh/close */}
      <div class="gp-head">
        <div class="gp-target-wrap" ref={el => { targetWrapRef = el }}>
          <span class="gp-to-mark" aria-hidden="true">
            <svg viewBox="0 0 58 40" fill="none">
              <defs>
                <linearGradient id="gpDdToGrad" x1="6" y1="4" x2="54" y2="36" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" style={{ 'stop-color': 'var(--gp-to-start)' }} />
                  <stop offset="52%" style={{ 'stop-color': 'var(--gp-to-mid)' }} />
                  <stop offset="100%" style={{ 'stop-color': 'var(--gp-to-end)' }} />
                </linearGradient>
              </defs>
              <path fill="url(#gpDdToGrad)" d="M23.1 4.6C23.5 3.6 24.8 3.6 25.1 4.6L19.1 29.8C18.6 32.0 19.6 33.1 21.1 33.1C22.3 33.1 23.6 32.2 24.9 30.8C25.3 30.4 26.0 30.9 25.6 31.5C23.6 34.1 21.1 35.6 18.6 35.6C15.5 35.6 13.9 33.6 14.7 30.0L20.4 6.2C20.6 5.4 22.8 5.2 23.1 4.6Z" />
              <path fill="url(#gpDdToGrad)" d="M7.6 16.5C14.8 14.9 22.8 13.9 30.8 13.3C31.5 13.25 31.6 14.2 30.9 14.35C22.9 15.25 15.1 16.3 8.1 17.75C7.3 17.9 7.0 16.65 7.6 16.5Z" />
              <path fill="url(#gpDdToGrad)" fill-rule="evenodd" d="M43.4 13.8C50.2 13.8 53.6 18.6 51.8 25.0C50.0 31.4 44.2 35.4 37.6 35.4C30.8 35.4 27.4 30.6 29.2 24.2C31.0 17.8 36.8 13.8 43.4 13.8ZM43.0 14.9C38.4 14.9 34.4 18.4 33.0 24.2C31.6 30.0 33.8 34.3 38.0 34.3C42.6 34.3 46.6 30.8 48.0 25.0C49.4 19.2 47.2 14.9 43.0 14.9Z" />
            </svg>
          </span>

          <button
            ref={el => { targetBtnRef = el }}
            type="button"
            class={['gp-target-btn', {
              'is-locked': isManuallyLocked(),
              'is-warn': props.targetRemoved || targetRoom()?.live === false,
              'is-arming': armed(),
            }]}
            disabled={!canOpenRoomMenu() || submitting()}
            aria-haspopup="listbox"
            aria-expanded={roomMenuOpen() ? 'true' : 'false'}
            data-testid="commerce-target-trigger"
            title={targetTitle()}
            onClick={() => { clearArmed(); setRoomMenuOpen(v => !v) }}
          >
            <span class="gp-avatar">
              {Array.from(targetName())[0] ?? '·'}
              <Show when={isManuallyLocked()}>
                <span class="gp-lock-badge" aria-hidden="true">
                  <Lock size={6.5} strokeWidth={2.8} />
                </span>
              </Show>
            </span>
            <span class="gp-room-name">{targetName()}</span>
            <Show when={targetDuplicateId()}>
              {id => <span class="gp-room-id mono">#{id()}</span>}
            </Show>
            <Show when={isFollowing() && roomPresent()}>
              <span class="gp-follow-dot" title="跟随焦点" />
            </Show>
            <ChevronDown size={11} strokeWidth={2.2} aria-hidden="true" />
          </button>

          <Show when={roomMenuOpen()}>
            <div class="gp-room-menu" role="listbox" aria-label="选择直播间" data-testid="gift-room-menu">
              <Show when={props.onToggleFollowFocus}>
                <div
                  class="gp-follow-row"
                  data-testid="gift-follow-focus-row"
                  onClick={() => {
                    clearArmed()
                    props.onToggleFollowFocus?.(!isFollowing())
                  }}
                >
                  <span>跟随焦点</span>
                  <button
                    type="button"
                    class="gp-toggle-pill"
                    role="switch"
                    aria-checked={isFollowing() ? 'true' : 'false'}
                    aria-label="跟随焦点"
                    data-testid="gift-follow-focus-switch"
                    onClick={e => {
                      e.stopPropagation()
                      clearArmed()
                      props.onToggleFollowFocus?.(!isFollowing())
                    }}
                  />
                </div>
              </Show>
              <For each={props.rooms}>
                {room => {
                  const isCur = () => room.biliId === props.targetRoomId && !props.targetRemoved
                  const isFocus = () => room.biliId === props.composerRoomId
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={isCur() ? 'true' : 'false'}
                      disabled={room.live === false}
                      class={['gp-room-option', { 'is-current': isCur() }]}
                      data-testid={`gift-room-option-${room.biliId}`}
                      title={`${room.name} #${room.biliId}`}
                      onClick={() => {
                        clearArmed()
                        setRoomMenuOpen(false)
                        targetBtnRef?.focus()
                        if (room.biliId !== props.targetRoomId || props.targetRemoved || isFollowing()) {
                          props.onSelectTarget(room.biliId)
                        }
                      }}
                    >
                      <span class="gp-room-option-left">
                        <span class="gp-avatar">
                          {Array.from(room.name)[0] ?? '·'}
                        </span>
                        <span class="gp-room-name">{room.name}</span>
                        <Show when={isFocus()}>
                          <span class="gp-follow-dot" title="当前焦点" />
                        </Show>
                      </span>
                      <span class="gp-room-option-right">
                        <span class="gp-room-option-id mono">#{room.biliId}</span>
                        <Show when={isCur()}>
                          <Check size={12} strokeWidth={2.5} aria-hidden="true" />
                        </Show>
                      </span>
                    </button>
                  )
                }}
              </For>
            </div>
          </Show>
        </div>

        <div class="gp-head-right">
          <span
            class={['gp-balance', { 'is-low': validation().short === '余额不足' }]}
            title={balanceTitle()}
            data-testid="gift-balance"
          >
            <svg width="13" height="9" viewBox="0 0 16 10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="1" y="1.5" width="11.5" height="7" rx="2" />
              <line x1="14.5" y1="3.8" x2="14.5" y2="6.2" />
            </svg>
            <Show
              when={!initialLoad()}
              fallback={<span class="gp-skel-bone gp-skel-bal" aria-label="加载中" />}
            >
              <strong class="mono">
                {!props.account.signedIn
                  ? '未登录'
                  : balanceNum() !== null
                    ? balanceNum()!.toLocaleString('zh-CN')
                    : '—'}
              </strong>
            </Show>
          </span>

          <button
            type="button"
            class={['gp-icon-btn', { 'is-spinning': loading() }]}
            aria-label="刷新"
            title="刷新"
            disabled={loading() || submitting()}
            data-testid="gift-refresh-btn"
            onClick={() => { clearArmed(); setSendError(null); refresh() }}
          >
            <RefreshCw size={12.5} strokeWidth={1.75} />
          </button>

          <button
            type="button"
            class="gp-icon-btn"
            aria-label="关闭"
            title="关闭"
            data-testid="gift-close-btn"
            onClick={() => props.onClose()}
          >
            <X size={12.5} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      {/* Main Two-Column Body */}
      <div class="gp-body">
        <div class="gp-shelf">
          <div class={['gp-tools', { 'is-searching': searching() }]}>
            <div class="gp-seg-rail" role="tablist" aria-label="礼物分类">
              <For each={tabs()}>
                {t => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab() === t.id ? 'true' : 'false'}
                    class="gp-seg-btn"
                    data-testid={t.kind === 'label' ? `gift-tab-label-${t.label}` : `gift-tab-${t.id}`}
                    onClick={() => setTab(t.id)}
                  >
                    <span>{t.label}</span>
                    <Show when={t.count !== undefined && t.count > 0}>
                      <span class="gp-seg-count mono">{t.count}</span>
                    </Show>
                  </button>
                )}
              </For>
            </div>

            <div class="gp-controls">
              <Show
                when={searching()}
                fallback={
                  <>
                    <button
                      type="button"
                      class={['gp-sort-btn', { 'is-active': sortMode() !== 'rank' }]}
                      data-sort={sortMode()}
                      data-testid="gift-price-sort"
                      title={sortTitle()}
                      aria-label={sortTitle()}
                      onClick={() => setSortMode(m => nextGiftSortMode(m))}
                    >
                      <span>价格</span>
                      <span class="gp-sort-arrows" aria-hidden="true">
                        <svg width="7" height="4.5" viewBox="0 0 8 5"><path class="gp-sort-tri up" d="M4 0L8 5H0L4 0Z" /></svg>
                        <svg width="7" height="4.5" viewBox="0 0 8 5"><path class="gp-sort-tri down" d="M4 5L0 0H8L4 5Z" /></svg>
                      </span>
                    </button>
                    <button
                      type="button"
                      class="gp-search-trigger"
                      aria-label="搜索礼物"
                      title="搜索"
                      data-testid="gift-search-open"
                      onClick={() => {
                        setSearching(true)
                        requestAnimationFrame(() => searchInputRef?.focus())
                      }}
                    >
                      <Search size={13} strokeWidth={2} />
                    </button>
                  </>
                }
              >
                <div class="gp-search-expanded">
                  <Search size={12.5} strokeWidth={2} aria-hidden="true" />
                  <input
                    ref={el => { searchInputRef = el }}
                    type="text"
                    value={search()}
                    placeholder="搜礼物名或电池数"
                    aria-label="搜索礼物"
                    data-testid="gift-search-input"
                    onInput={e => setSearch(e.currentTarget.value)}
                  />
                  <button
                    type="button"
                    class="gp-search-clear"
                    aria-label="关闭搜索"
                    data-testid="gift-search-close"
                    onClick={() => { setSearching(false); setSearch('') }}
                  >
                    <X size={12} strokeWidth={2.2} />
                  </button>
                </div>
              </Show>
            </div>
          </div>

          <div class="gp-scroll" ref={el => { scrollRef = el }}>
            <div class="gp-grid" role="listbox" aria-label="礼物列表">
              <Show
                when={!initialLoad()}
                fallback={
                  <For each={Array.from({ length: 12 }, (_, i) => (i % 4) + Math.floor(i / 4))}>
                    {delay => (
                      <div class="gp-skel-card" aria-hidden="true" style={{ '--gp-sk-delay': String(delay) }}>
                        <div class="gp-skel-bone gp-skel-circle" />
                        <div class="gp-skel-bone gp-skel-line-name" />
                        <div class="gp-skel-bone gp-skel-line-price" />
                      </div>
                    )}
                  </For>
                }
              >
                <Show
                  when={filteredItems().length > 0}
                  fallback={
                    <div class="gp-empty" role="status">
                      <span>{loadError() ?? (tab() === 'bag' ? '背包暂无礼物' : '没有找到礼物')}</span>
                      <Show when={loadError() && roomPresent()}>
                        <button type="button" class="gp-mini-btn" style={{ padding: '0 14px', flex: 'none' }} onClick={refresh}>重试</button>
                      </Show>
                    </div>
                  }
                >
                  <For each={filteredItems()}>
                    {(item, index) => {
                      const [near, setNear] = createSignal(false)
                      const [imgFailed, setImgFailed] = createSignal(false)
                      let cardEl: HTMLDivElement | undefined
                      function detach() {
                        if (!cardEl) return
                        observer?.unobserve(cardEl)
                        nearby.delete(cardEl)
                        cardEl = undefined
                      }
                      function reveal() {
                        detach()
                        setNear(true)
                      }
                      onCleanup(detach)

                      const expiry = createMemo(() =>
                        item.category === 'bag'
                          ? formatShortExpiry(item.bagExpiresAt, item.bagExpiresLabel, nowMs())
                          : undefined,
                      )
                      const selected = () => selectedGiftId() === item.id
                      const unavailable = () => Boolean(item.unavailableReason) || (item.category === 'bag' && expiry()?.text === '已过期')
                      const waveDelay = () => {
                        const i = index()
                        const col = i % 4
                        const row = Math.floor(i / 4)
                        return Math.min((3 - col) + Math.max(0, 2 - row), 7)
                      }

                      return (
                        <div
                          ref={el => { cardEl = el; watchCard(el, reveal) }}
                          role="option"
                          aria-selected={selected() ? 'true' : 'false'}
                          aria-disabled={unavailable() || pendingOrder() ? 'true' : 'false'}
                          tabindex={0}
                          class={['gp-card', {
                            'is-selected': selected(),
                            'is-unavailable': unavailable(),
                            'is-entering': justLoaded() && index() < 12,
                          }]}
                          style={justLoaded() && index() < 12 ? { '--gp-stagger': String(waveDelay()) } : undefined}
                          data-testid={`gift-card-${item.id}`}
                          title={item.unavailableReason ? `${item.name} · ${item.unavailableReason}` : item.name}
                          onFocus={reveal}
                          onClick={() => chooseGift(item.id)}
                          onKeyDown={e => {
                            if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                              e.preventDefault()
                              chooseGift(item.id)
                            }
                          }}
                        >
                          <Show when={item.category === 'bag'}>
                            <span class={['gp-card-badge mono', expiry()?.urgent ? 'is-warn' : 'is-bag']}>
                              余{item.bagStock ?? 0}
                            </span>
                          </Show>
                          <Show when={item.category === 'blindbox'}>
                            <span class="gp-card-badge is-blind">盲盒</span>
                          </Show>
                          <div class="gp-card-icon">
                            <Show
                              when={near() && item.iconUrl && !imgFailed()}
                              fallback={<GiftGlyph kind={item.glyph} size={22} />}
                            >
                              <img
                                src={item.iconUrl}
                                alt=""
                                decoding="async"
                                referrerpolicy="no-referrer"
                                onError={() => setImgFailed(true)}
                              />
                            </Show>
                          </div>
                          <div class="gp-card-name">{item.name}</div>
                          <div class="gp-card-price mono">{formatGiftCardPrice(item, expiry())}</div>
                        </div>
                      )
                    }}
                  </For>
                </Show>
              </Show>
            </div>
          </div>

          <Show when={!hasSelection() && pendingOrder()}>
            {renderTimeoutStrip('is-shelf-footer')}
          </Show>
        </div>

        {/* Right Showcase Drawer (Only rendered when a gift is selected) */}
        <Show when={hasSelection() ? selectedGift() : undefined}>
          {gift => {
            const [heroFailed, setHeroFailed] = createSignal(false)
            createEffect(() => gift().id, () => {
              setHeroFailed(false)
            })
            const cap = () => quantityCap(gift())
            const presets = () => allowedPresets(gift())
            const expiry = createMemo(() =>
              gift().category === 'bag'
                ? formatShortExpiry(gift().bagExpiresAt, gift().bagExpiresLabel, nowMs())
                : undefined,
            )

            return (
              <aside class="gp-stage" aria-label="已选礼物" data-testid="gift-stage">
                <div class="gp-stage-hero">
                  <div class="gp-stage-icon">
                    <Show
                      when={gift().iconUrl && !heroFailed()}
                      fallback={<GiftGlyph kind={gift().glyph} size={32} />}
                    >
                      <img
                        src={gift().iconUrl}
                        alt=""
                        decoding="async"
                        referrerpolicy="no-referrer"
                        onError={() => setHeroFailed(true)}
                      />
                    </Show>
                  </div>
                  <div class="gp-stage-meta">
                    <div class="gp-stage-name">{pendingOrder()?.giftName ?? gift().name}</div>
                    <div class={['gp-stage-sub mono', { 'is-warn': !pendingOrder() && expiry()?.urgent }]}>
                      <Show when={pendingOrder()} fallback={formatGiftStageSubtitle(gift(), expiry())}>
                        {order => orderSummary(order())}
                      </Show>
                    </div>
                    <Show when={props.account.signedIn}>
                      <div class="gp-order-target" title={props.account.name + ' · UID ' + props.account.uid}>
                        <span>{props.account.name || props.account.uid}</span>
                        <span class="mono">→ #{props.targetRoomId}</span>
                      </div>
                    </Show>
                    <Show when={sendError()}>
                      {err => <div class="gp-stage-error" role="alert">{err()}</div>}
                    </Show>
                  </div>
                </div>

                <div class="gp-stage-bottom">
                  <div class="gp-qty-row">
                    <Show when={presets().length > 1}>
                      <div class="gp-qty-presets">
                        <For each={presets()}>
                          {q => (
                            <button
                              type="button"
                              class={['gp-qty-chip mono', { 'is-active': quantity() === q }]}
                              data-testid={`gift-qty-${q}`}
                              disabled={submitting() || Boolean(pendingOrder())}
                              onClick={() => { clearArmed(); setSendError(null); setSentPulse(false); setQuantity(q) }}
                            >
                              ×{q}
                            </button>
                          )}
                        </For>
                      </div>
                    </Show>

                    <div class="gp-qty-stepper">
                      <button
                        type="button"
                        aria-label="减少数量"
                        data-testid="gift-qty-minus"
                        disabled={quantity() <= 1 || submitting() || Boolean(pendingOrder())}
                        onClick={() => stepQty(-1)}
                      >
                        <Minus size={12} strokeWidth={2.2} />
                      </button>
                      <input
                        type="text"
                        inputmode="numeric"
                        class="mono"
                        aria-label="赠送数量"
                        data-testid="gift-qty-input"
                        value={qtyInput()}
                        aria-invalid={!quantity() || quantity() > cap() ? 'true' : 'false'}
                        readonly={gift().allowCustomQuantity === false || submitting() || Boolean(pendingOrder())}
                        onInput={e => {
                          if (e.currentTarget.readOnly) return
                          clearArmed()
                          setSentPulse(false)
                          setSendError(null)
                          setQtyInput(e.currentTarget.value)
                        }}
                      />
                      <button
                        type="button"
                        aria-label="增加数量"
                        data-testid="gift-qty-plus"
                        disabled={quantity() >= cap() || submitting() || Boolean(pendingOrder())}
                        onClick={() => stepQty(1)}
                      >
                        <Plus size={12} strokeWidth={2.2} />
                      </button>
                    </div>
                  </div>

                  <Show
                    when={!pendingOrder()}
                    fallback={renderTimeoutStrip()}
                  >
                    <Show
                      when={!sentPulse()}
                      fallback={
                        <button
                          type="button"
                          class="gp-cta is-sent"
                          data-testid="gift-sent-btn"
                          onClick={() => setSentPulse(false)}
                        >
                          <Check size={14} strokeWidth={2.6} aria-hidden="true" />
                          <span>已送出</span>
                        </button>
                      }
                    >
                      <Show
                        when={armed()}
                        fallback={
                          <button
                            type="button"
                            class="gp-cta"
                            data-testid="gift-send-btn"
                            disabled={!validation().ok || submitting()}
                            onClick={handleSendClick}
                          >
                            {submitting()
                              ? '发送中…'
                              : validation().ok
                                ? formatGiftSendCta(gift(), quantity())
                                : validation().short}
                          </button>
                        }
                      >
                        <button
                          type="button"
                          class={['gp-cta is-armed', {
                            'is-ultra': totalBatteries() >= 10000,
                            'is-arm-lock': armLock(),
                          }]}
                          data-testid="gift-confirm-armed-btn"
                          onClick={handleSendClick}
                        >
                          <span>{formatGiftArmedCta(gift(), quantity())}</span>
                          <span class="gp-arm-drain" aria-hidden="true" />
                        </button>
                      </Show>
                    </Show>
                  </Show>
                </div>
              </aside>
            )
          }}
        </Show>
      </div>
    </section>
  )
}
