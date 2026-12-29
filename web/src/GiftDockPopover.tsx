import { createViewMotion } from './view-motion.ts'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import {
  AlertTriangle,
  Check,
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
import type {
  CommerceGiftItem,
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
import { CommerceConfirmationTarget, CommerceOrderLink, CommerceTargetRail, orderReference, restoreCommerceFocus } from './CommerceTargetRail.tsx'
import { useCommerceContext, useConfirmationGuard, type CommercePanelProps, type ConfirmationIdentity } from './use-commerce-context.ts'

type GiftFilterTab = 'all' | 'bag' | 'blindbox' | 'fav'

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

function bagExpiry(gift: CommerceGiftItem) {
  if (gift.bagExpiresLabel) return gift.bagExpiresLabel
  if (!gift.bagExpiresAt) return '有效期未知'
  return new Date(gift.bagExpiresAt).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' }) + ' 到期'
}

function giftLimit(gift: CommerceGiftItem) {
  return gift.maxQuantity ? `单次最多 ${gift.maxQuantity} 个` : '数量限制未知'
}

function giftDescription(gift: CommerceGiftItem) {
  return [
    gift.platformGiftId && `#${gift.platformGiftId}`,
    gift.categoryLabel ?? (gift.platformGiftId ? '分类未知' : undefined),
    gift.priceGold !== null && gift.cnyPerUnit && `¥${Number((gift.unitPrice * gift.cnyPerUnit).toFixed(3))}/个`,
    giftLimit(gift),
    gift.unavailableReason,
  ].filter(Boolean).join(' · ')
}

function giftCost(gift: CommerceGiftItem, quantity: number) {
  return gift.category === 'bag' ? 0 : gift.unitLabel === '电池' && typeof gift.priceGold === 'number'
    ? gift.priceGold * quantity / 100 : gift.unitPrice * quantity
}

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

export function GiftDockPopover(props: CommercePanelProps) {
  const session = openCommerceSession()
  const demo = session.mode === 'demo'
  const [journalError, setJournalError] = createSignal(false)
  const canQuery = demo || typeof session.bridge?.queryGiftOrder === 'function'
  const canSend = demo || typeof session.bridge?.sendGift === 'function'

  const [filterTab, setFilterTab] = createSignal<GiftFilterTab>('all')
  let shelf: HTMLDivElement | undefined
  const categories: GiftFilterTab[] = ['all', 'bag', 'blindbox', 'fav']
  createViewMotion(() => categories.indexOf(filterTab()), () => shelf)
  const [cheapOnly, setCheapOnly] = createSignal(false)
  const [searchOpen, setSearchOpen] = createSignal(false)
  const [searchQuery, setSearchQuery] = createSignal('')
  const [favorites, setFavorites] = createSignal<Set<string>>(loadFavoriteGiftIds(session.mode))

  const [selectedGiftId, setSelectedGiftId] = createSignal<string>('')
  const [quantity, setQuantity] = createSignal(1)
  const [confirmSnapshot, setConfirmSnapshot] = createSignal<(GiftConfirmationSnapshot & ConfirmationIdentity) | null>(null)
  const [submitting, setSubmitting] = createSignal(false)
  const [pendingRequestId, setPendingRequestId] = createSignal<string | null>(null)
  const [receipt, setReceipt] = createSignal<GiftOrderReceipt | null>(null)

  const { uid: accountUid, roomPresent, loading, loadError, setLoadError, refresh, data: activeContext } = useCommerceContext(
    props, session, fetchGiftContext,
    () => {
      setConfirmSnapshot(null)
      setPendingRequestId(null)
      setSelectedGiftId('')
      setQuantity(1)
    },
    data => {
      if (data.pendingOrder && !receipt() && !submitting()) {
        giftOrders.restore(session.mode, data.pendingOrder)
      }
      if (!data.items.some(item => item.id === selectedGiftId())) {
        const first = data.items.find(item => !item.unavailableReason) ?? data.items[0]
        setSelectedGiftId(first?.id ?? '')
        setQuantity(defaultQuantity(first))
      }
    },
  )

  // Reopening a panel reattaches to the original request, including its late result.
  createEffect(
    () => ({ uid: accountUid(), roomId: props.targetRoomId }),
    ({ uid, roomId }) => {
      setConfirmSnapshot(null)
      setPendingRequestId(null)
      setReceipt(null)
      setSubmitting(false)
      setJournalError(false)
      if (!roomId || !uid) return
      return giftOrders.watch(session.mode, uid, roomId, (next, busy) => {
        setSubmitting(busy)
        setReceipt(next)
        setJournalError(busy && !next)
        if (next && !busy) refresh()
      })
    },
  )

  const bagCount = createMemo(() =>
    (activeContext()?.items ?? []).filter(item => item.category === 'bag' && (item.bagStock ?? 0) > 0).length,
  )

  const emptyShelf = createMemo(() => {
    const ctx = activeContext()
    if (!ctx) return '礼物目录不可用'
    if (filterTab() === 'bag') {
      if (!props.account.signedIn) return '登录后可查看背包'
      if (!ctx.items.some(item => item.category === 'bag')) {
        return ctx.warning ? '暂无可用背包礼物' : '背包为空'
      }
    }
    return ctx.items.length ? '没有匹配的礼物' : '当前房间暂无礼物'
  })

  const filteredItems = createMemo(() => {
    const items = activeContext()?.items ?? []
    const tab = filterTab()
    const query = searchQuery().trim().toLowerCase()
    const favs = favorites()
    return items.filter(item => {
      if (tab === 'bag' && item.category !== 'bag') return false
      if (tab === 'blindbox' && item.category !== 'blindbox') return false
      if (tab === 'fav' && !favs.has(item.id) && !item.recent) return false
      if (cheapOnly() && (item.unitPrice > 50 || item.priceGold === null)) return false
      return !query || [item.name, item.platformGiftId, item.categoryLabel, item.bagScopeLabel, item.bagBatchId]
        .some(value => value?.toLowerCase().includes(query))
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
      const cap = quantityCap(gift)
      setQuantity(current => {
        if (gift.allowCustomQuantity === false && !allowedPresets(gift).includes(current)) return defaultQuantity(gift)
        return Math.max(1, Math.min(cap, current))
      })
    },
  )

  const validation = createMemo(() => {
    const ctx = activeContext()
    if (!ctx || ctx.error) {
      return {
        ok: false as const,
        reason: props.account.reason ?? loadError() ?? (loading() ? '正在读取礼物…' : '当前房间礼物目录尚未就绪。'),
        maxAllowedQty: 1,
      }
    }
    if (ctx.sendDisabledReason || !canSend) {
      return { ok: false as const, reason: ctx.sendDisabledReason ?? '当前连接仅支持浏览礼物，暂不能赠送。', maxAllowedQty: 1 }
    }
    return validateGiftSelection({
      account: props.account,
      roomPresent: roomPresent(),
      roomRemovedAfterLock: props.targetRemoved,
      gift: selectedGift(),
      quantity: quantity(),
      balance: ctx.balance ?? null,
      balanceUnit: ctx.balanceUnit,
    })
  })

  const blockReason = createMemo(() => {
    const result = validation()
    if (result.ok || !selectedGift() || result.reason === loadError()) return null
    return result.reason
  })

  const staleConfirmReason = useConfirmationGuard(
    confirmSnapshot, activeContext, loading, validation,
    snap => detectGiftConfirmationStale(snap, {
      accountUid: props.account.uid,
      roomId: props.targetRoomId,
      roomPresent: roomPresent(),
      gift: selectedGift(),
      quantity: quantity(),
    }),
  )

  const balanceText = createMemo(() => {
    if (!props.account.signedIn) return '未登录'
    const ctx = activeContext()
    if (!ctx || ctx.balance === null) return loading() ? '读取余额…' : '余额未知'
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
    if (submitting() || loading() || receipt() || confirmSnapshot()) return
    const gift = selectedGift()
    if (!gift || !props.targetRoomId || !validation().ok) return
    setPendingRequestId(createClientRequestId('gift'))
    const quote = activeContext()
    if (!quote) return
    setConfirmSnapshot({
      anchorUid: quote.anchorUid,
      canonicalRoomId: quote.canonicalRoomId,
      balance: quote.balance,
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
      refresh()
      return
    }
    if (receipt() || staleConfirmReason() || !validation().ok) return
    if (!isCommerceSessionCurrent(session)) {
      setConfirmSnapshot(null)
      setLoadError(demo ? '消费预览连接已变化，请重新打开面板。' : '消费连接已变化，请重新打开面板。')
      return
    }
    const requestId = pendingRequestId()
    if (!requestId) return
    const roomName = activeContext()?.anchorName ?? formatCommerceRoomLabel(props.rooms, props.targetRoomId)

    const uncertain: GiftOrderReceipt = {
      orderId: requestId,
      clientRequestId: requestId,
      roomId: snap.roomId,
      roomName,
      accountUid: snap.accountUid,
      giftId: snap.giftId,
      giftName: gift.name,
      quantity: snap.quantity,
      actualCost: giftCost(gift, snap.quantity),
      unitLabel: gift.unitLabel,
      isBag: gift.category === 'bag',
      status: 'uncertain',
      message: demo ? '模拟结果待核对，未真实发送或扣费。' : '网络中断或超时，无法确认扣费结果。已禁止重复赠送，请查看本机记录并核对官方消费记录。',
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
    if (!current || submitting() || !canQuery) return
    if (!isCommerceSessionCurrent(session)) {
      setLoadError(demo ? '消费预览连接已变化，请重新打开面板。' : '消费连接已变化，请重新打开面板。')
      return
    }
    try {
      await giftOrders.run(session.mode, 'query', current, () =>
        queryGiftOrderStatus(current.orderId, current.roomId, current.accountUid, session))
    } catch {
      setLoadError('无法读取本机回执，请核对官方消费记录。')
    }
  }

  function chooseGift(item: CommerceGiftItem) {
    setSelectedGiftId(item.id)
    setQuantity(defaultQuantity(item))
    setConfirmSnapshot(null)
  }

  const quickQuantities = createMemo(() => {
    const gift = selectedGift()
    return gift ? allowedPresets(gift) : []
  })

  function step(direction: 1 | -1) {
    const gift = selectedGift()
    if (!gift) return quantity()
    if (gift.allowCustomQuantity === false) {
      const presets = quickQuantities()
      return presets[presets.indexOf(quantity()) + direction] ?? quantity()
    }
    return direction === -1 ? Math.max(1, quantity() - 1)
      : quantity() < validation().maxAllowedQty ? quantity() + 1 : quantity()
  }

  const actualCostLabel = createMemo(() => {
    const gift = selectedGift()
    if (!gift) return ''
    if (gift.category === 'bag') return `背包 ×${quantity()}`
    if (gift.priceGold === null) return '价格未知'
    const total = giftCost(gift, quantity())
    const cny = gift.cnyPerUnit ? `（¥${Number((total * gift.cnyPerUnit).toFixed(3))}）` : ''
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
          composerRoomId={props.composerRoomId}
          targetRemoved={props.targetRemoved}
          balanceText={balanceText()}
          anchorName={activeContext()?.anchorName}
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
            onClick={() => { setCheapOnly(v => !v); setConfirmSnapshot(null) }}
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
                placeholder="名称、ID、分类…"
                value={searchQuery()}
                onInput={e => { setSearchQuery(e.currentTarget.value); setConfirmSnapshot(null) }}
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
            onClick={refresh}
          >
            <RefreshCw size={12} strokeWidth={1.9} class={loading() ? 'is-spinning' : undefined} />
          </button>
        </div>
      </div>

      <Show when={journalError()}>
        <div class="commerce-inline-banner is-error" role="alert">
          无法读取待核对记录，已阻止提交。
          <CommerceOrderLink openOfficialOrders={session.bridge?.openOfficialOrders} onError={setLoadError} />
        </div>
      </Show>
      <Show when={activeContext()?.warning}>
        {warning => <div class="commerce-inline-banner" role="status">{warning()}</div>}
      </Show>
      <Show when={loadError()}>
        {err => <div class="commerce-inline-banner is-error" role="alert">{err()}</div>}
      </Show>

      <div ref={el => { shelf = el }} class="gift-shelf" tabindex={-1} role="listbox" aria-label="可选礼物列表" data-testid="gift-shelf">
        <Show
          when={!loading() || (activeContext()?.items.length ?? 0) > 0}
          fallback={(
            <div class="gift-shelf-empty" role="status">
              <Loader2 size={14} class="is-spinning" aria-hidden="true" />
              <span>正在读取礼物…</span>
            </div>
          )}
        >
          <Show
            when={filteredItems().length > 0}
            fallback={(
              <Show when={!loadError()}>
                <div class="gift-shelf-empty" role="status">{emptyShelf()}</div>
              </Show>
            )}
          >
            <For each={filteredItems()}>
              {item => {
                const description = giftDescription(item)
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
                    title={`${item.name} · ${description}`}
                    aria-description={description}
                    onClick={() => chooseGift(item)}
                    onKeyDown={e => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault()
                        chooseGift(item)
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
                      <Show when={isUnavailable()}>
                        <span class="gift-card-sub">不可用</span>
                      </Show>
                      <button
                        type="button"
                        class={['gift-fav-btn', { 'is-active': isFav() }]}
                        aria-label={isFav() ? `取消收藏 ${item.name}` : `收藏 ${item.name}`}
                        onClick={e => toggleFavorite(item.id, e)}
                      >
                        <Star size={11} filled={isFav()} />
                      </button>
                    </div>
                    <div class="gift-card-name">
                      {item.category === 'blindbox' && !item.name.includes('盲盒') ? `盲盒 · ${item.name}` : item.name}
                    </div>
                    <div class="gift-card-meta mono">
                      {item.category === 'bag'
                        ? `库存 ×${item.bagStock ?? 0}`
                        : item.priceGold === null ? '价格未知' : `${item.unitPrice} ${item.unitLabel}`}
                    </div>
                    <Show when={item.category === 'bag'}>
                      <div class="gift-card-sub">{bagExpiry(item)}</div>
                    </Show>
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
                  <Show when={selectedGift()}>
                    {item => (
                      <div class="gift-disclosure-text" data-testid="gift-details">
                        {item().category === 'bag'
                          ? `批次 ${item().bagBatchId ?? '未知'} · ${bagExpiry(item())} · ${item().bagScopeLabel ?? '适用范围未知'} · 不自动补买`
                          : item().category === 'blindbox'
                            ? item().blindboxNote ?? '奖品面值以开箱结果为准'
                            : `${item().name} · ${giftLimit(item())}`}
                      </div>
                    )}
                  </Show>
                  <Show when={blockReason()}>
                    {reason => <span class="gift-disclosure-error" role="status" data-testid="gift-block-reason">{reason()}</span>}
                  </Show>
                </div>

                <div class="gift-dock-actions">
                  <div class="commerce-stepper" aria-label="赠送数量">
                    <button
                      type="button"
                      class="commerce-step-btn"
                      aria-label="减少数量"
                      disabled={step(-1) === quantity()}
                      onClick={() => setQuantity(step(-1))}
                    >
                      <Minus size={11} />
                    </button>
                    <span class="commerce-step-val mono" data-testid="gift-qty-value">{quantity()}</span>
                    <button
                      type="button"
                      class="commerce-step-btn"
                      aria-label="增加数量"
                      disabled={step(1) === quantity()}
                      onClick={() => setQuantity(step(1))}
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
                ref={restoreCommerceFocus}
                tabindex={-1}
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
                        <CommerceConfirmationTarget
                          account={props.account}
                          rooms={props.rooms}
                          roomId={snap().roomId}
                          quote={activeContext()}
                          balance={balanceText()}
                          demo={demo}
                        />
                        <span>
                          {selectedGift()?.name} × <strong class="mono">{snap().quantity}</strong> · {demo ? '模拟消耗' : '实际消耗'} <strong class="mono">{actualCostLabel()}</strong>
                          {selectedGift()?.category === 'blindbox' ? '（奖品面值以开箱结果为准）' : ''}
                          {selectedGift()?.category === 'bag' ? `（背包批次 ${snap().bagBatchId}，库存 ${snap().bagStock}，不自动补买）` : ''}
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
                    onClick={() => {
                      setConfirmSnapshot(null)
                      setPendingRequestId(null)
                      restoreCommerceFocus(shelf)
                    }}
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
                  ? '平台已受理'
                  : cur().status === 'broadcast_delayed'
                    ? '已扣费 · 等待房间广播'
                    : cur().status === 'rejected'
                      ? '赠送未完成'
                      : '结果待核对 · 禁止重复赠送'}
              </strong>
              <Show when={!demo && !submitting()}>
                <span class="mono">{orderReference(cur())}</span>
                <span>{cur().roomName} ({cur().roomId}) · {cur().giftName} ×{cur().quantity}
                  {cur().status === 'confirmed' ? cur().isBag ? ' · 背包赠送' : ` · 报价 ${cur().actualCost} ${cur().unitLabel}，扣费以官方记录为准` : ''}
                </span>
              </Show>
              <span>{submitting() ? '正在处理，请勿重复提交。' : cur().message}</span>
            </div>
            <div class="commerce-receipt-actions">
              <Show when={cur().status === 'uncertain' || cur().status === 'broadcast_delayed'}>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={submitting() || !canQuery}
                  title={canQuery ? '仅读取本机保存的回执，实际扣费请核对官方消费记录。' : '无法读取本机回执，请前往官方核对。'}
                  data-testid="gift-query-order-btn"
                  onClick={() => void refreshPendingOrder()}
                >
                  {!canQuery ? '本机记录不可用' : submitting() ? '处理中…' : '查看本机回执'}
                </button>
              </Show>
              <Show when={!demo}>
                <CommerceOrderLink openOfficialOrders={session.bridge?.openOfficialOrders} onError={setLoadError} />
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
