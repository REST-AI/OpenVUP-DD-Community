import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import {
  AlertTriangle,
  Check,
  ExternalLink,
  Flower,
  Heart,
  Loader2,
  Mic,
  Minus,
  Package,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  X,
} from './icons.tsx'
import type { ComposerRoom } from './composer-types.ts'
import type {
  CommerceAccountView,
  CommerceGiftItem,
  GiftContextData,
  GiftGlyphKind,
  GiftOrderReceipt,
} from './commerce-types.ts'
import {
  BILI_OFFICIAL_ORDER_URL,
  createClientRequestId,
  detectGiftConfirmationStale,
  fetchGiftContext,
  formatCommerceRoomLabel,
  loadFavoriteGiftIds,
  isCommerceSessionCurrent,
  openCommerceSession,
  queryGiftOrderStatus,
  saveFavoriteGiftIds,
  submitGiftOrder,
  validateGiftSelection,
  type GiftConfirmationSnapshot,
} from './commerce-client.ts'
import { giftOrders } from './commerce-orders.ts'
import { CommerceTargetRail } from './CommerceTargetRail.tsx'

type GiftFilterTab = 'all' | 'bag' | 'blindbox' | 'fav'

function GiftGlyph(props: { kind: GiftGlyphKind }) {
  switch (props.kind) {
    case 'box':
      return <Package size={15} strokeWidth={1.8} aria-hidden="true" />
    case 'spark':
      return <Sparkles size={15} strokeWidth={1.8} aria-hidden="true" />
    case 'mic':
      return <Mic size={15} strokeWidth={1.8} aria-hidden="true" />
    case 'heart':
      return <Heart size={15} strokeWidth={1.8} aria-hidden="true" />
    case 'badge':
      return <Star size={15} strokeWidth={1.8} aria-hidden="true" />
    case 'flower':
    default:
      return <Flower size={15} strokeWidth={1.8} aria-hidden="true" />
  }
}

export function GiftDockPopover(props: {
  account: CommerceAccountView
  rooms: readonly ComposerRoom[]
  targetRoomId: string | undefined
  watchFocusRoomId: string | undefined
  targetRemoved: boolean
  onSelectTarget: (biliId: string) => void
  onClose: () => void
}) {
  const session = openCommerceSession()
  const demo = session.mode === 'demo'
  const [context, setContext] = createSignal<GiftContextData | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [refreshTick, setRefreshTick] = createSignal(0)

  const [filterTab, setFilterTab] = createSignal<GiftFilterTab>('all')
  const [cheapOnly, setCheapOnly] = createSignal(false)
  const [searchOpen, setSearchOpen] = createSignal(false)
  const [searchQuery, setSearchQuery] = createSignal('')
  const [favorites, setFavorites] = createSignal<Set<string>>(loadFavoriteGiftIds(session.mode))

  const [selectedGiftId, setSelectedGiftId] = createSignal<string>('')
  const [quantity, setQuantity] = createSignal(1)
  const [confirmSnapshot, setConfirmSnapshot] = createSignal<GiftConfirmationSnapshot | null>(null)
  const [submitting, setSubmitting] = createSignal(false)
  const [pendingRequestId, setPendingRequestId] = createSignal<string | null>(null)
  const [receipt, setReceipt] = createSignal<GiftOrderReceipt | null>(null)

  const roomPresent = createMemo(() =>
    !props.targetRemoved && Boolean(props.targetRoomId) && props.rooms.some(r => r.biliId === props.targetRoomId && r.live !== false),
  )

  // Reopening a panel reattaches to the original request, including its late result.
  createEffect(
    () => ({ uid: props.account.uid, roomId: props.targetRoomId }),
    ({ uid, roomId }) => {
      setConfirmSnapshot(null)
      setPendingRequestId(null)
      setReceipt(null)
      setSubmitting(false)
      if (!roomId || !uid) return
      return giftOrders.watch(session.mode, uid, roomId, (next, busy) => {
        setSubmitting(busy)
        setReceipt(next)
        if (busy && !next) setLoadError('无法读取待核对记录，已阻止提交。')
        if (next && !busy) setRefreshTick(t => t + 1)
      })
    },
  )

  // Load room gift catalog & bag whenever target room or account changes
  createEffect(
    () => ({
      roomId: props.targetRoomId,
      uid: props.account.uid,
      removed: props.targetRemoved,
      tick: refreshTick(),
    }),
    ({ roomId, uid, removed }) => {
      if (!roomId || !uid || removed) {
        setContext(null)
        setLoading(false)
        return
      }
      let cancelled = false
      const prev = context()
      if (prev && (prev.roomId !== roomId || prev.accountUid !== uid)) {
        setContext(null)
      }
      setLoading(true)
      setLoadError(null)
      void fetchGiftContext(roomId, uid, session).then(data => {
        if (cancelled) return
        setContext(data)
        setLoading(false)
        if (data.error) setLoadError(data.error)
        if (!data.items.some(item => item.id === selectedGiftId()) && data.items.length > 0) {
          const firstAvailable = data.items.find(item => !item.unavailableReason) ?? data.items[0]
          setSelectedGiftId(firstAvailable.id)
          setQuantity(1)
        }
      }).catch(() => {
        if (cancelled) return
        setContext(null)
        setLoading(false)
        setLoadError('无法加载当前房间礼物目录，请稍后重试。')
      })
      return () => { cancelled = true }
    },
  )

  const activeContext = createMemo<GiftContextData | null>(() => {
    const ctx = context()
    if (!ctx) return null
    if (ctx.roomId !== props.targetRoomId || ctx.accountUid !== props.account.uid) return null
    return ctx
  })

  const bagCount = createMemo(() =>
    (activeContext()?.items ?? []).filter(item => item.category === 'bag' && (item.bagStock ?? 0) > 0).length,
  )

  const filteredItems = createMemo(() => {
    const items = activeContext()?.items ?? []
    const tab = filterTab()
    const query = searchQuery().trim().toLowerCase()
    const favs = favorites()
    return items.filter(item => {
      if (tab === 'bag' && item.category !== 'bag') return false
      if (tab === 'blindbox' && item.category !== 'blindbox') return false
      if (tab === 'fav' && !favs.has(item.id) && !item.recent) return false
      if (cheapOnly() && item.unitPrice > 50) return false
      if (query && !item.name.toLowerCase().includes(query) && !(item.bagScopeLabel?.toLowerCase().includes(query))) {
        return false
      }
      return true
    })
  })

  const selectedGift = createMemo<CommerceGiftItem | undefined>(() => {
    return filteredItems().find(item => item.id === selectedGiftId())
  })

  // Clamp quantity whenever bag stock shrinks or gift changes
  createEffect(
    () => selectedGift(),
    gift => {
      if (!gift) return
      const cap = gift.category === 'bag' ? Math.max(1, gift.bagStock ?? 0) : (gift.maxQuantity ?? 999)
      if (quantity() > cap) setQuantity(cap)
    },
  )

  const validation = createMemo(() => {
    const ctx = activeContext()
    if (!ctx || ctx.error) {
      return {
        ok: false as const,
        reason: props.account.reason ?? loadError() ?? (loading() ? '正在读取当前房间礼物目录…' : '当前房间礼物目录尚未就绪。'),
        maxAllowedQty: 1,
      }
    }
    return validateGiftSelection({
      account: props.account,
      roomPresent: roomPresent(),
      roomRemovedAfterLock: props.targetRemoved,
      gift: selectedGift(),
      quantity: quantity(),
      balance: ctx.balance ?? null,
      balanceUnit: ctx.balanceUnit ?? '电池',
    })
  })

  const staleConfirmReason = createMemo(() => {
    const snap = confirmSnapshot()
    if (!snap) return null
    const reason = detectGiftConfirmationStale(snap, {
      accountUid: props.account.uid,
      roomId: props.targetRoomId,
      roomPresent: roomPresent(),
      gift: selectedGift(),
      quantity: quantity(),
    })
    const check = validation()
    return reason ?? (loading() ? '正在刷新，请稍候。' : !check.ok ? check.reason : null)
  })

  const balanceText = createMemo(() => {
    if (!props.account.signedIn) return '未登录'
    const ctx = activeContext()
    if (!ctx || ctx.balance === null) return loading() ? '读取余额…' : '--'
    return `${demo ? '模拟余额' : '余额'} ${ctx.balance} ${ctx.balanceUnit}`
  })

  function toggleFavorite(giftId: string, event: MouseEvent) {
    event.stopPropagation()
    setFavorites(prev => {
      const next = new Set(prev)
      if (next.has(giftId)) next.delete(giftId)
      else next.add(giftId)
      saveFavoriteGiftIds(session.mode, next)
      return next
    })
  }

  function armConfirmation() {
    if (submitting() || loading() || receipt()) return
    const gift = selectedGift()
    if (!gift || !props.targetRoomId || !validation().ok) return
    setPendingRequestId(createClientRequestId('gift'))
    setConfirmSnapshot({
      accountUid: props.account.uid,
      roomId: props.targetRoomId,
      giftId: gift.id,
      quantity: quantity(),
      unitPrice: gift.unitPrice,
      quoteVersion: gift.quoteVersion,
      category: gift.category,
      unitLabel: gift.unitLabel,
      bagBatchId: gift.bagBatchId,
      bagStock: gift.category === 'bag' ? gift.bagStock : undefined,
    })
  }

  async function commitGift() {
    if (submitting()) return
    const snap = confirmSnapshot()
    const gift = selectedGift()
    if (!snap || !gift || !props.targetRoomId) return
    if (gift.bagExpiresAt !== undefined && !(gift.bagExpiresAt > Date.now())) {
      setConfirmSnapshot(null)
      setRefreshTick(t => t + 1)
      return
    }
    if (receipt() || staleConfirmReason() || !validation().ok) return
    if (!isCommerceSessionCurrent(session)) {
      setConfirmSnapshot(null)
      setLoadError('消费预览连接已变化，请重新打开面板。')
      return
    }
    const requestId = pendingRequestId() ?? createClientRequestId('gift')
    const roomName = formatCommerceRoomLabel(props.rooms, props.targetRoomId)

    const uncertain: GiftOrderReceipt = {
      orderId: requestId,
      clientRequestId: requestId,
      roomId: snap.roomId,
      roomName,
      accountUid: snap.accountUid,
      giftId: snap.giftId,
      giftName: gift.name,
      quantity: snap.quantity,
      actualCost: gift.category === 'bag' ? 0 : gift.unitPrice * snap.quantity,
      unitLabel: gift.unitLabel,
      isBag: gift.category === 'bag',
      status: 'uncertain',
      message: demo ? '模拟结果待核对，未真实发送或扣费。' : '网络中断或超时，无法确认扣费结果。已禁止重复赠送，请先查询原单或前往官方记录核对。',
      officialCheckUrl: demo ? undefined : BILI_OFFICIAL_ORDER_URL,
      updatedAt: Date.now(),
    }
    setConfirmSnapshot(null)
    setPendingRequestId(null)
    try {
      await giftOrders.run(session.mode, 'submit', uncertain, () => submitGiftOrder({
        clientRequestId: requestId,
        roomId: snap.roomId,
        accountUid: snap.accountUid,
        giftId: snap.giftId,
        quantity: snap.quantity,
        expectedUnitPrice: snap.unitPrice,
        quoteVersion: snap.quoteVersion,
        bagBatchId: gift.bagBatchId,
      }, { roomName, gift }, session))
    } catch {
      setLoadError('无法保存待核对记录，已阻止提交。')
    }
  }

  async function refreshPendingOrder() {
    const current = receipt()
    if (!current || submitting()) return
    if (!isCommerceSessionCurrent(session)) {
      setLoadError('消费预览连接已变化，请重新打开面板。')
      return
    }
    try {
      await giftOrders.run(session.mode, 'query', current, () =>
        queryGiftOrderStatus(current.orderId, current.roomId, current.accountUid, session))
    } catch {
      setLoadError('无法核验原单，请稍后重试。')
    }
  }

  const quickQuantities = createMemo(() => {
    const gift = selectedGift()
    const base = gift?.quickQuantities ?? [1, 5, 10]
    const cap = gift?.category === 'bag' ? (gift.bagStock ?? 0) : (gift?.maxQuantity ?? 999)
    return base.filter(q => q <= cap)
  })

  const actualCostLabel = createMemo(() => {
    const gift = selectedGift()
    if (!gift) return ''
    if (gift.category === 'bag') return `背包 ×${quantity()}`
    const total = gift.unitPrice * quantity()
    const cny = gift.cnyPerUnit ? `（¥${(total * gift.cnyPerUnit).toFixed(1)}）` : ''
    return `${total} ${gift.unitLabel}${cny}`
  })

  return (
    <section
      class="composer-popover commerce-popover gift-dock-popover"
      role="region"
      aria-label="直播间礼物与背包托盘"
      data-testid="gift-dock-popover"
    >
      <Show when={demo}>
        <div class="commerce-preview-note" data-testid="commerce-preview-note">仅本地模拟 · 不会真实发送或扣费</div>
      </Show>
      <div class="gift-dock-top">
        <CommerceTargetRail
          account={props.account}
          rooms={props.rooms}
          targetRoomId={props.targetRoomId}
          watchFocusRoomId={props.watchFocusRoomId}
          targetRemoved={props.targetRemoved}
          balanceText={balanceText()}
          mode={session.mode}
          onSelectTarget={biliId => {
            setConfirmSnapshot(null)
            props.onSelectTarget(biliId)
          }}
        />
        <button
          type="button"
          class="icon-button commerce-close-btn"
          aria-label="关闭礼物托盘"
          title="关闭"
          onClick={() => props.onClose()}
        >
          <X size={13} strokeWidth={1.9} />
        </button>
      </div>

      <div class="gift-dock-controls">
        <div class="commerce-seg-rail" role="tablist" aria-label="礼物分类">
          <button
            type="button"
            role="tab"
            aria-selected={filterTab() === 'all' ? 'true' : 'false'}
            class={['commerce-seg-btn', { 'is-active': filterTab() === 'all' }]}
            data-testid="gift-tab-all"
            onClick={() => { setFilterTab('all'); setConfirmSnapshot(null) }}
          >
            全部
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterTab() === 'bag' ? 'true' : 'false'}
            class={['commerce-seg-btn', { 'is-active': filterTab() === 'bag' }]}
            data-testid="gift-tab-bag"
            onClick={() => { setFilterTab('bag'); setConfirmSnapshot(null) }}
          >
            背包 <span class="mono">{bagCount()}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterTab() === 'blindbox' ? 'true' : 'false'}
            class={['commerce-seg-btn', { 'is-active': filterTab() === 'blindbox' }]}
            data-testid="gift-tab-blindbox"
            onClick={() => { setFilterTab('blindbox'); setConfirmSnapshot(null) }}
          >
            盲盒
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterTab() === 'fav' ? 'true' : 'false'}
            class={['commerce-seg-btn', { 'is-active': filterTab() === 'fav' }]}
            data-testid="gift-tab-fav"
            onClick={() => { setFilterTab('fav'); setConfirmSnapshot(null) }}
          >
            常用
          </button>
        </div>

        <div class="gift-dock-tools">
          <button
            type="button"
            class={['commerce-chip-btn', { 'is-active': cheapOnly() }]}
            aria-pressed={cheapOnly() ? 'true' : 'false'}
            data-testid="gift-filter-cheap"
            onClick={() => setCheapOnly(v => !v)}
          >
            ≤50
          </button>

          <Show
            when={searchOpen()}
            fallback={(
              <button
                type="button"
                class="icon-button commerce-mini-icon"
                aria-label="搜索礼物"
                title="搜索礼物"
                data-testid="gift-search-toggle"
                onClick={() => setSearchOpen(true)}
              >
                <Search size={12.5} strokeWidth={1.9} />
              </button>
            )}
          >
            <div class="gift-search-box">
              <Search size={11.5} strokeWidth={1.9} aria-hidden="true" />
              <input
                type="search"
                aria-label="搜索礼物名称"
                placeholder="搜礼物…"
                value={searchQuery()}
                onInput={e => setSearchQuery(e.currentTarget.value)}
              />
              <button
                type="button"
                class="icon-button"
                aria-label="清空搜索"
                onClick={() => { setSearchQuery(''); setSearchOpen(false) }}
              >
                <X size={11} />
              </button>
            </div>
          </Show>

          <button
            type="button"
            class="icon-button commerce-mini-icon"
            aria-label="刷新礼物与背包"
            title="刷新"
            onClick={() => setRefreshTick(t => t + 1)}
          >
            <RefreshCw size={12} strokeWidth={1.9} class={loading() ? 'is-spinning' : undefined} />
          </button>
        </div>
      </div>

      <Show when={loadError()}>
        {err => <div class="commerce-inline-banner is-error" role="alert">{err()}</div>}
      </Show>

      <div class="gift-shelf" role="listbox" aria-label="可选礼物列表" data-testid="gift-shelf">
        <Show
          when={!loading() || (activeContext()?.items.length ?? 0) > 0}
          fallback={(
            <div class="gift-shelf-empty" role="status">
              <Loader2 size={14} class="is-spinning" aria-hidden="true" />
              <span>正在读取当前房间礼物目录…</span>
            </div>
          )}
        >
          <Show
            when={filteredItems().length > 0}
            fallback={<div class="gift-shelf-empty" role="status">当前筛选下暂无可用礼物</div>}
          >
            <For each={filteredItems()}>
              {item => {
                const isSelected = () => selectedGift()?.id === item.id
                const isFav = () => favorites().has(item.id)
                const isUnavailable = () => Boolean(item.unavailableReason) || (item.category === 'bag' && (item.bagStock ?? 0) <= 0)
                return (
                  <div
                    role="option"
                    aria-selected={isSelected() ? 'true' : 'false'}
                    aria-disabled={isUnavailable() ? 'true' : 'false'}
                    tabindex={0}
                    class={[
                      'gift-dock-card',
                      {
                        'is-selected': isSelected(),
                        'is-unavailable': isUnavailable(),
                        'is-bag': item.category === 'bag',
                        'is-blindbox': item.category === 'blindbox',
                      },
                    ]}
                    data-testid={`gift-card-${item.id}`}
                    onClick={() => {
                      setSelectedGiftId(item.id)
                      setQuantity(1)
                      setConfirmSnapshot(null)
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setSelectedGiftId(item.id)
                        setQuantity(1)
                        setConfirmSnapshot(null)
                      }
                    }}
                  >
                    <div class="gift-card-top">
                      <span class={['gift-card-emblem', `is-${item.category}`]}>
                        <Show
                          when={item.iconUrl}
                          fallback={<GiftGlyph kind={item.glyph} />}
                        >
                          {url => <img src={url()} alt="" referrerpolicy="no-referrer" />}
                        </Show>
                      </span>
                      <button
                        type="button"
                        class={['gift-fav-btn', { 'is-active': isFav() }]}
                        aria-label={isFav() ? `取消收藏 ${item.name}` : `收藏 ${item.name}`}
                        onClick={e => toggleFavorite(item.id, e)}
                      >
                        <Star size={11} filled={isFav()} />
                      </button>
                    </div>
                    <div class="gift-card-name" title={item.name}>{item.name}</div>
                    <div class="gift-card-meta mono">
                      {item.category === 'bag'
                        ? `库存 ×${item.bagStock ?? 0}`
                        : `${item.unitPrice} ${item.unitLabel}`}
                    </div>
                    <div class="gift-card-sub">
                      {item.unavailableReason
                        ? '暂不可用'
                        : item.category === 'bag'
                          ? (item.bagExpiresLabel ?? '背包批次')
                          : item.category === 'blindbox'
                            ? '盲盒·实付结算'
                            : item.cnyPerUnit
                              ? `¥${(item.unitPrice * item.cnyPerUnit).toFixed(1)}/个`
                              : '常规道具'}
                    </div>
                  </div>
                )
              }}
            </For>
          </Show>
        </Show>
      </div>

      {/* Bottom Single-Row Action / Inline Confirmation Gate / Receipt */}
      <Show
        when={receipt()}
        fallback={(
          <Show
            when={confirmSnapshot()}
            fallback={(
              <div class="gift-dock-footer" data-testid="gift-dock-footer">
                <div class="gift-dock-disclosure">
                  <Show
                    when={!validation().ok}
                    fallback={(
                      <span class="gift-disclosure-text">
                        {selectedGift()?.blindboxNote
                          ?? (selectedGift()?.category === 'bag'
                            ? `${selectedGift()?.bagExpiresLabel ?? ''} · ${selectedGift()?.bagScopeLabel ?? '库存不足不自动补买'}`
                            : selectedGift()
                              ? `向 ${formatCommerceRoomLabel(props.rooms, props.targetRoomId)} 赠送 ${selectedGift()!.name}，${demo ? '模拟消耗' : '实际消耗'}按确认页为准。`
                              : '请选择礼物')}
                      </span>
                    )}
                  >
                    <span class="gift-disclosure-error" role="status" data-testid="gift-block-reason">
                      {validation().ok ? '' : (validation() as { ok: false; reason: string }).reason}
                    </span>
                  </Show>
                </div>

                <div class="gift-dock-actions">
                  <div class="commerce-stepper" aria-label="赠送数量">
                    <button
                      type="button"
                      class="commerce-step-btn"
                      aria-label="减少数量"
                      disabled={quantity() <= 1}
                      onClick={() => setQuantity(q => Math.max(1, q - 1))}
                    >
                      <Minus size={11} />
                    </button>
                    <span class="commerce-step-val mono" data-testid="gift-qty-value">{quantity()}</span>
                    <button
                      type="button"
                      class="commerce-step-btn"
                      aria-label="增加数量"
                      disabled={quantity() >= validation().maxAllowedQty}
                      onClick={() => setQuantity(q => Math.min(validation().maxAllowedQty, q + 1))}
                    >
                      <Plus size={11} />
                    </button>
                  </div>

                  <Show when={quickQuantities().length > 1}>
                    <div class="gift-quick-qtys">
                      <For each={quickQuantities()}>
                        {q => (
                          <button
                            type="button"
                            class={['commerce-chip-btn mono', { 'is-active': quantity() === q }]}
                            data-testid={`gift-qty-${q}`}
                            onClick={() => setQuantity(q)}
                          >
                            ×{q}
                          </button>
                        )}
                      </For>
                    </div>
                  </Show>

                  <button
                    type="button"
                    class="add-button commerce-primary-btn"
                    disabled={submitting() || loading() || !validation().ok}
                    data-testid="gift-arm-btn"
                    onClick={armConfirmation}
                  >
                    {demo ? '核对模拟赠送' : '核对赠送'}{selectedGift() ? ` · ${actualCostLabel()}` : ''}
                  </button>
                </div>
              </div>
            )}
          >
            {snap => (
              <div
                class={['commerce-confirm-bar', { 'is-stale': Boolean(staleConfirmReason()) }]}
                role="region"
                aria-label="赠送前二次核对"
                data-testid="gift-confirm-bar"
              >
                <div class="commerce-confirm-summary">
                  <Show when={demo}><strong>本地模拟，不会真实发送或扣费</strong></Show>
                  <Show
                    when={staleConfirmReason()}
                    fallback={(
                      <>
                        <span>
                          <strong>{props.account.name}</strong> → <strong>{formatCommerceRoomLabel(props.rooms, snap().roomId)}</strong>
                          <span class="mono"> ({snap().roomId})</span>
                        </span>
                        <span>
                          {selectedGift()?.name} × <strong class="mono">{snap().quantity}</strong> · {demo ? '模拟消耗' : '实际消耗'} <strong class="mono">{actualCostLabel()}</strong>
                          {selectedGift()?.category === 'blindbox' ? '（奖品面值以开箱结果为准）' : ''}
                          {selectedGift()?.category === 'bag' ? '（背包批次，不自动补买）' : ''}
                        </span>
                      </>
                    )}
                  >
                    {reason => (
                      <span class="commerce-stale-msg" role="alert" data-testid="gift-confirm-stale">
                        <AlertTriangle size={12} aria-hidden="true" />
                        {reason()}
                      </span>
                    )}
                  </Show>
                </div>
                <div class="commerce-confirm-actions">
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={submitting()}
                    onClick={() => { setConfirmSnapshot(null); setPendingRequestId(null) }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    class="add-button commerce-commit-btn"
                    disabled={submitting() || Boolean(staleConfirmReason())}
                    data-testid="gift-commit-btn"
                    onClick={() => void commitGift()}
                  >
                    {submitting() ? '提交中…' : demo ? '模拟赠送' : '确认赠送'}
                  </button>
                </div>
              </div>
            )}
          </Show>
        )}
      >
        {cur => (
          <div
            class={[
              'commerce-receipt-bar',
              {
                'is-ok': cur().status === 'confirmed',
                'is-warn': cur().status === 'broadcast_delayed',
                'is-error': cur().status === 'rejected' || cur().status === 'uncertain',
              },
            ]}
            role="status"
            data-testid="gift-receipt-bar"
            data-receipt-status={cur().status}
          >
            <div class="commerce-receipt-text">
              <strong>
                <Show when={cur().status === 'confirmed'}><Check size={12} aria-hidden="true" /></Show>
                <Show when={cur().status !== 'confirmed'}><AlertTriangle size={12} aria-hidden="true" /></Show>
                {demo ? '本地模拟回执 · 未真实发送或扣费' : submitting() ? '等待原单回执' : cur().status === 'confirmed'
                  ? `平台回执成功 · 单号 ${cur().orderId}`
                  : cur().status === 'broadcast_delayed'
                    ? `已扣费 · 等待房间广播（${cur().orderId}）`
                    : cur().status === 'rejected'
                      ? `赠送被拒绝（${cur().orderId}）`
                      : `结果待核对 · 禁止重复赠送（${cur().orderId}）`}
              </strong>
              <span>{submitting() ? '正在处理，请勿重复提交。' : cur().message}</span>
            </div>
            <div class="commerce-receipt-actions">
              <Show when={cur().status === 'uncertain' || cur().status === 'broadcast_delayed'}>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={submitting()}
                  data-testid="gift-query-order-btn"
                  onClick={() => void refreshPendingOrder()}
                >
                  {submitting() ? '查询中…' : '查询原单'}
                </button>
              </Show>
              <Show when={cur().officialCheckUrl?.startsWith('https://link.bilibili.com/') && (cur().status === 'uncertain' || cur().status === 'rejected')}>
                <a
                  class="quiet-button commerce-ext-link"
                  href={cur().officialCheckUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  官方核对 <ExternalLink size={11} aria-hidden="true" />
                </a>
              </Show>
              <Show when={cur().status === 'confirmed' || cur().status === 'rejected'}>
                <button
                  type="button"
                  class="add-button commerce-primary-btn"
                  data-testid="gift-receipt-dismiss"
                  onClick={() => setReceipt(null)}
                >
                  完成
                </button>
              </Show>
            </div>
          </div>
        )}
      </Show>
    </section>
  )
}
