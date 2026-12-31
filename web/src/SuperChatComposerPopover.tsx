import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js'
import { Portal } from '@solidjs/web'
import { AlertTriangle, Check, Loader2, RefreshCw, Shield, X, Zap } from './icons.tsx'
import { displayedMessageId, markOpenReceipt } from './sc-public-receipt.ts'
import type {
  SendSuperChatRequest,
  SuperChatOrderReceipt,
  SuperChatTierOption,
} from './commerce-types.ts'
import {
  BILI_OFFICIAL_ORDER_URL,
  buildSuperChatStages,
  createClientRequestId,
  detectSuperChatConfirmationStale,
  fetchSuperChatConfig,
  formatCommerceRoomLabel,
  isCommerceSessionCurrent,
  loadSuperChatDrafts,
  openCommerceSession,
  querySuperChatOrderStatus,
  saveSuperChatDrafts,
  submitSuperChatOrder,
  superChatDraftKey,
  superChatReceiptTitle,
  validateSuperChatDraft,
  type SuperChatConfirmationSnapshot,
  type SuperChatDraftEntry,
} from './commerce-client.ts'
import { superChatOrders } from './commerce-orders.ts'
import { CommerceOrderLink, CommerceTargetRail, orderReference, restoreCommerceFocus } from './CommerceTargetRail.tsx'
import { useCommerceContext, useConfirmationGuard, type CommercePanelProps, type ConfirmationIdentity } from './use-commerce-context.ts'

type Review = SuperChatConfirmationSnapshot & ConfirmationIdentity & {
  clientRequestId: string
  tier: SuperChatTierOption
}

function orderRequest(snap: Review, quoteVersion: string): SendSuperChatRequest {
  const { clientRequestId, roomId, accountUid, tierId, amount, text } = snap
  return { clientRequestId, roomId, accountUid, tierId, amount, text, quoteVersion }
}

const submittingStages = {
  submit: { state: 'active', label: '提交中' },
  charge: { state: 'pending', label: '等待回执' },
  audit: { state: 'pending', label: '待审核' },
  display: { state: 'pending', label: '待展示' },
} as const

const batteryFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const formatBatteries = (amount: number) => batteryFormatter.format(amount * 10)
const shortTierAmount = (tier: SuperChatTierOption) =>
  tier.amount >= 1000 && tier.amount % 1000 === 0
    ? `${tier.currencySymbol}${tier.amount / 1000}k`
    : `${tier.currencySymbol}${tier.amount}`

const formatDurationFull = (label: string) =>
  label.replace(/^(\d+)m$/, '$1 分钟').replace(/^(\d+)s$/, '$1 秒').replace(/^(\d+)h$/, '$1 小时')

function focusStep(element: HTMLElement) {
  restoreCommerceFocus(element)
  queueMicrotask(() => {
    if (element.isConnected) element.scrollIntoView({ block: 'nearest' })
  })
}

function ArtToMark() {
  return (
    <svg viewBox="0 0 58 40" fill="currentColor" aria-hidden="true">
      <path d="M23.1 4.6C23.5 3.6 24.8 3.6 25.1 4.6L19.1 29.8C18.6 32.0 19.6 33.1 21.1 33.1C22.3 33.1 23.6 32.2 24.9 30.8C25.3 30.4 26.0 30.9 25.6 31.5C23.6 34.1 21.1 35.6 18.6 35.6C15.5 35.6 13.9 33.6 14.7 30.0L20.4 6.2C20.6 5.4 22.8 5.2 23.1 4.6Z" />
      <path d="M7.6 16.5C14.8 14.9 22.8 13.9 30.8 13.3C31.5 13.25 31.6 14.2 30.9 14.35C22.9 15.25 15.1 16.3 8.1 17.75C7.3 17.9 7.0 16.65 7.6 16.5Z" />
      <path fill-rule="evenodd" d="M43.4 13.8C50.2 13.8 53.6 18.6 51.8 25.0C50.0 31.4 44.2 35.4 37.6 35.4C30.8 35.4 27.4 30.6 29.2 24.2C31.0 17.8 36.8 13.8 43.4 13.8ZM43.0 14.9C38.4 14.9 34.4 18.4 33.0 24.2C31.6 30.0 33.8 34.3 38.0 34.3C42.6 34.3 46.6 30.8 48.0 25.0C49.4 19.2 47.2 14.9 43.0 14.9Z" />
    </svg>
  )
}

export function SuperChatComposerPopover(props: CommercePanelProps) {
  const session = openCommerceSession()
  const demo = session.mode === 'demo'
  const [journalError, setJournalError] = createSignal(false)
  const canQuery = demo || typeof session.bridge?.querySuperChatOrder === 'function'
  const desktopReview = session.bridge?.reviewSuperChat
  const canSend = demo || (typeof session.bridge?.sendSuperChat === 'function'
    && (!import.meta.env.PROD || typeof desktopReview === 'function'))

  const [drafts, setDrafts] = createSignal<Record<string, SuperChatDraftEntry>>(loadSuperChatDrafts(session.mode))
  const [confirmSnapshot, setConfirmSnapshot] = createSignal<Review | null>(null)
  const [reviewError, setReviewError] = createSignal<string | null>(null)
  const [composing, setComposing] = createSignal(false)
  const [returned, setReturned] = createSignal(false)
  const [sentNotice, setSentNotice] = createSignal<SuperChatOrderReceipt | null>(null)
  const [submitting, setSubmitting] = createSignal(false)
  const [sending, setSending] = createSignal(false)
  const [showDetails, setShowDetails] = createSignal(false)
  const [receipt, setReceipt] = createSignal<SuperChatOrderReceipt | null>(null)

  let textareaRef: HTMLTextAreaElement | undefined
  let receiptActions: HTMLDivElement | undefined
  let receiptAmount: HTMLSpanElement | undefined
  let sentNoticeTimer: number | undefined
  let landedRequestId: string | undefined

  onCleanup(() => { if (sentNoticeTimer !== undefined) clearTimeout(sentNoticeTimer) })

  function showSentWhisper(order: SuperChatOrderReceipt) {
    if (sentNoticeTimer !== undefined) clearTimeout(sentNoticeTimer)
    landedRequestId = order.clientRequestId
    setSentNotice(order)
    sentNoticeTimer = window.setTimeout(() => setSentNotice(null), 3600)
  }

  function revisitReceipt() {
    const order = sentNotice()
    if (!order || order.accountUid !== accountUid() || order.roomId !== props.targetRoomId
      || receipt() || submitting() || confirmSnapshot()) return
    setSentNotice(null)
    setShowDetails(true)
    setReceipt(order)
  }

  // Repeat queries for the same message must not replay its flight.
  // Once the matching public SC card lands and finishes its flight, close the loop back to compose.
  const displayedId = createMemo(() => demo ? undefined : displayedMessageId(receipt()))
  createEffect(displayedId, id => {
    const order = untrack(receipt)
    if (id && receiptAmount && order && order.clientRequestId !== landedRequestId) {
      return markOpenReceipt(id, order, receiptAmount, props.account.name, () => {
        const current = receipt()
        if (!current || current.clientRequestId !== order.clientRequestId || displayedMessageId(current) !== id
          || showDetails() || submitting() || current.accountUid !== accountUid() || current.roomId !== props.targetRoomId) return
        setReceipt(null)
        showSentWhisper(current)
      })
    }
  })

  // A settled receipt can be several lines taller than the in-flight state.
  // Keep its actions in view in short windows without taking keyboard focus.
  createEffect(() => !submitting() && receipt() && { details: showDetails() }, settled => {
    if (!settled) return
    const frame = requestAnimationFrame(() => {
      if (receiptActions?.isConnected) receiptActions.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  })

  const { uid: accountUid, roomPresent, loading, loadError, setLoadError, refresh, data: activeConfig } = useCommerceContext(
    props, session, fetchSuperChatConfig,
    () => {
      setConfirmSnapshot(null)
      setReviewError(null)
      setReturned(false)
      setSentNotice(null)
      setComposing(false)
    },
    data => {
      if (data.pendingOrder && !receipt() && !submitting()) {
        superChatOrders.restore(session.mode, data.pendingOrder)
      }
    },
  )

  const currentDraftKey = createMemo(() =>
    props.targetRoomId ? superChatDraftKey(props.account.uid, props.targetRoomId) : '',
  )

  const currentDraft = createMemo<SuperChatDraftEntry>(() => {
    const key = currentDraftKey()
    return (key ? drafts()[key] : undefined) ?? { text: '', updatedAt: 0 }
  })

  function patchDraftForKey(key: string, patch: Partial<SuperChatDraftEntry>) {
    if (!key) return
    setDrafts(prev => {
      const next = {
        ...prev,
        [key]: {
          text: patch.text ?? prev[key]?.text ?? '',
          tierId: patch.tierId ?? prev[key]?.tierId,
          updatedAt: Date.now(),
        },
      }
      saveSuperChatDrafts(session.mode, next)
      return next
    })
  }

  function patchDraft(patch: Partial<SuperChatDraftEntry>) {
    setConfirmSnapshot(null)
    setReviewError(null)
    setReturned(false)
    if (sentNotice()) {
      if (sentNoticeTimer !== undefined) clearTimeout(sentNoticeTimer)
      setSentNotice(null)
    }
    patchDraftForKey(currentDraftKey(), patch)
  }

  // Reopening a panel reattaches to the original request, including its late result.
  createEffect(
    () => ({ uid: accountUid(), roomId: props.targetRoomId }),
    ({ uid, roomId }) => {
      setConfirmSnapshot(null)
      setReviewError(null)
      setReceipt(null)
      setSubmitting(false)
      setSending(false)
      setShowDetails(false)
      setJournalError(false)
      if (!roomId || !uid) return
      return superChatOrders.watch(session.mode, uid, roomId, (next, busy, action) => {
        setSubmitting(busy)
        setSending(action === 'submit')
        setReceipt(next)
        setJournalError(busy && !next)
        if (!next || busy) return
        if (next.status === 'rejected' || next.status === 'revise_required') setShowDetails(true)
        if ((next.status === 'displaying' || next.status === 'display_ended')
          && currentDraft().text.trim() === next.text) {
          patchDraftForKey(superChatDraftKey(uid, roomId), { text: '' })
        }
        refresh()
      })
    },
  )

  const activeTier = createMemo<SuperChatTierOption | undefined>(() => {
    const tiers = activeConfig()?.tiers ?? []
    if (!tiers.length) return undefined
    const chosenId = currentDraft().tierId
    return chosenId ? tiers.find(t => t.id === chosenId) : tiers.find(t => !t.unavailableReason) ?? tiers[0]
  })

  const validation = createMemo(() => {
    const cfg = activeConfig()
    if (!cfg || cfg.error) {
      return {
        ok: false as const,
        reason: props.account.reason ?? loadError() ?? (loading() ? '正在读取当前房间醒目留言档位…' : '当前房间醒目留言档位尚未就绪。'),
        textLength: currentDraft().text.trim().length,
      }
    }
    const reason = !cfg.enabled ? cfg.disabledReason ?? '当前直播间未开启醒目留言。'
      : cfg.sendDisabledReason ?? (!canSend ? '当前连接仅支持浏览档位，暂不能发送醒目留言。'
        : currentDraft().tierId && !activeTier() ? '草稿所选档位已不可用，请重新选择。' : null)
    if (reason) return { ok: false as const, reason, textLength: currentDraft().text.trim().length }
    return validateSuperChatDraft({
      account: props.account,
      roomPresent: roomPresent(),
      roomRemovedAfterLock: props.targetRemoved,
      configEnabled: cfg.enabled,
      configDisabledReason: cfg.disabledReason,
      tier: activeTier(),
      text: currentDraft().text,
      balanceCny: cfg.balanceCny ?? null,
    })
  })

  const staleConfirmReason = useConfirmationGuard(
    confirmSnapshot, activeConfig, loading, validation,
    snap => detectSuperChatConfirmationStale(snap, {
      accountUid: props.account.uid,
      roomId: props.targetRoomId,
      roomPresent: roomPresent(),
      tier: activeTier(),
      text: currentDraft().text,
    }),
  )

  const balanceText = createMemo(() => {
    if (!props.account.signedIn) return '未登录'
    const cfg = activeConfig()
    if (!cfg || cfg.balanceCny === null) return loading() ? '…' : '余额未知'
    return `${demo ? '模拟余额' : '余额'} ¥${cfg.balanceCny}`
  })

  const batteries = createMemo(() => {
    const amount = activeConfig()?.balanceCny
    return props.account.signedIn && amount != null && Number.isFinite(amount) ? formatBatteries(amount) : undefined
  })

  const isLockedByPendingOrder = createMemo(() => {
    const cur = receipt()
    return Boolean(cur && (cur.status === 'auditing' || cur.status === 'uncertain'))
  })

  function armConfirmation() {
    if (composing() || submitting() || loading() || receipt() || confirmSnapshot()) return
    const tier = activeTier()
    if (!tier || !props.targetRoomId || !validation().ok || isLockedByPendingOrder()) return
    const quote = activeConfig()
    if (!quote || !isCommerceSessionCurrent(session)) {
      setReviewError('消费连接已变化，请重新打开面板。')
      return
    }
    setReviewError(null)
    setConfirmSnapshot({
      clientRequestId: createClientRequestId('sc'),
      tier,
      anchorUid: quote.anchorUid,
      canonicalRoomId: quote.canonicalRoomId,
      balance: quote.balanceCny,
      accountUid: props.account.uid,
      roomId: props.targetRoomId,
      tierId: tier.id,
      amount: tier.amount,
      text: currentDraft().text.trim(),
      quoteVersion: tier.quoteVersion,
    })
  }

  function backToDraft(error: string | null = null) {
    setConfirmSnapshot(null)
    setReviewError(error)
    setReturned(!error)
    // The host consumes the original quote even when the user cancels.
    if (desktopReview) refresh()
    queueMicrotask(() => textareaRef?.focus())
  }

  // The desktop review does not start an order or its network timer. Removing
  // the panel, changing the recipient or losing the account revokes the wait.
  createEffect(confirmSnapshot, snap => {
    if (!snap || !desktopReview) return
    let waiting = true
    void desktopReview(orderRequest(snap, snap.quoteVersion)).then(version => {
      if (!waiting || confirmSnapshot() !== snap) return
      waiting = false
      if (!version || typeof version !== 'string') return backToDraft()
      if (staleConfirmReason() || receipt() || !validation().ok) {
        return backToDraft('账号、房间或档位已变化，请重新核对。')
      }
      void commitSuperChat(snap, version)
    }, error => {
      if (!waiting || confirmSnapshot() !== snap) return
      waiting = false
      backToDraft(error instanceof Error ? error.message : '核对页未就绪，本次未提交。')
    })
    return () => {
      if (!waiting) return
      waiting = false
      void session.bridge?.cancelSuperChatReview?.(snap.clientRequestId).catch(() => {})
    }
  })

  async function commitSuperChat(snap: Review, version: string) {
    if (submitting() || snap !== confirmSnapshot() || !props.targetRoomId) return
    if (receipt() || staleConfirmReason() || !validation().ok) return
    const tier = snap.tier
    if (!isCommerceSessionCurrent(session)) {
      setConfirmSnapshot(null)
      setLoadError(demo ? '消费预览连接已变化，请重新打开面板。' : '消费连接已变化，请重新打开面板。')
      return
    }
    const requestId = snap.clientRequestId
    const roomName = activeConfig()?.anchorName ?? formatCommerceRoomLabel(props.rooms, props.targetRoomId)

    const amountLabel = `${tier.currencySymbol}${snap.amount}`
    const uncertain: SuperChatOrderReceipt = {
      orderId: requestId,
      clientRequestId: requestId,
      roomId: snap.roomId,
      roomName,
      accountUid: snap.accountUid,
      amount: snap.amount,
      currencySymbol: tier.currencySymbol,
      durationLabel: tier.durationLabel,
      text: snap.text,
      status: 'uncertain',
      message: demo ? '模拟结果待核对，未真实发送或扣费。' : '暂未取得完整回执。已阻止重复提交，请核对原单或查看 B 站消费记录。',
      stages: buildSuperChatStages('uncertain', amountLabel),
      officialCheckUrl: demo ? undefined : BILI_OFFICIAL_ORDER_URL,
      updatedAt: Date.now(),
    }
    setShowDetails(false)
    setConfirmSnapshot(null)
    setReviewError(null)
    try {
      await superChatOrders.run(session.mode, 'submit', uncertain, () =>
        submitSuperChatOrder(orderRequest(snap, version), { roomName, tier }, session))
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
      await superChatOrders.run(session.mode, 'query', current, () =>
        querySuperChatOrderStatus(current.orderId, current.roomId, current.accountUid, session))
      if (receipt()?.clientRequestId === current.clientRequestId && receipt()?.status === 'uncertain') setShowDetails(true)
    } catch {
      setLoadError('无法核对回执，请稍后重试。')
    }
  }

  function handleTextareaKeyDown(event: KeyboardEvent) {
    if (composing() && event.key === 'Escape') event.stopPropagation()
    if (event.isComposing || event.repeat || event.keyCode === 229) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      armConfirmation()
    }
  }

  const editing = () => !confirmSnapshot() && !receipt()
  const inlineConfirm = () => Boolean(confirmSnapshot() && !desktopReview && !receipt())
  const viewAmount = () => receipt()?.amount ?? confirmSnapshot()?.amount ?? activeTier()?.amount
  const duration = () => receipt()?.durationLabel ?? confirmSnapshot()?.tier.durationLabel ?? activeTier()?.durationLabel
  const tierToneClass = createMemo(() => {
    const amount = receipt()?.amount
    return 'is-sc-' + (amount ? amount >= 1000 ? 'high' : amount >= 100 ? 'mid' : 'base'
      : confirmSnapshot()?.tier.visualTier ?? activeTier()?.visualTier ?? 'base')
  })
  const capacity = createMemo(() => {
    const limit = activeTier()?.maxLength
    if (!limit || !editing()) return 0
    return validation().textLength / limit
  })
  const limitTone = () => capacity() > 1 ? 'is-over' : capacity() >= 0.85 ? 'is-near' : ''
  const displayTiers = createMemo(() => activeConfig()?.tiers ?? [])
  const selectedTier = (tier: SuperChatTierOption) => tier === activeTier()
  const tierIndex = createMemo(() => Math.max(0, displayTiers().findIndex(selectedTier)))
  const tierCount = () => displayTiers().length
  const leverPosition = createMemo(() => (tierIndex() + 0.5) / Math.max(1, tierCount()))
  function selectTier(tier: SuperChatTierOption) {
    if (!loading() && !tier.unavailableReason && currentDraft().tierId !== tier.id) patchDraft({ tierId: tier.id })
  }
  const shortBalance = (tier: SuperChatTierOption) => {
    const balance = activeConfig()?.balanceCny
    return balance != null && tier.amount > balance
  }
  const tabTier = () => activeTier() && !activeTier()?.unavailableReason ? activeTier()
    : activeConfig()?.tiers.find(t => !t.unavailableReason)
  function navigateTiers(event: KeyboardEvent & { currentTarget: HTMLElement }) {
    const keys = ['ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight', 'Home', 'End']
    if (event.isComposing || !keys.includes(event.key)) return
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
    const index = event.target instanceof HTMLInputElement
      ? buttons.findIndex(button => button.tabIndex === 0)
      : buttons.indexOf(event.target as HTMLButtonElement)
    if (index < 0) return
    event.preventDefault()
    event.stopPropagation()
    const offset = ['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1 : 1
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + offset + buttons.length) % buttons.length
    buttons[next].focus()
    buttons[next].click()
  }

  return (
    <section
      class={['composer-popover commerce-popover sc-composer-popover', tierToneClass(), {
        'is-short-balance': editing() && activeTier() && shortBalance(activeTier()!),
        'is-inline-confirm': inlineConfirm(),
      }]}
      role="region"
      aria-label="发送醒目留言面板"
      data-testid="sc-composer-popover"
      onKeyDown={event => {
        if (confirmSnapshot() && event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
          if (desktopReview) {
            event.preventDefault()
            event.stopPropagation()
            backToDraft()
          }
        }
      }}
      data-step={receipt() ? 'receipt' : confirmSnapshot() ? 'review' : 'compose'}
    >
      <div class="sc-prism-glint" aria-hidden="true" />

      <Show when={demo && !receipt() && !inlineConfirm()}>
        <div class="commerce-preview-note" data-testid="commerce-preview-note">
          <Shield size={13} aria-hidden="true" />仅本地模拟 · 不会真实发送或扣费
          <span class="mono">DEMO</span>
        </div>
      </Show>

      <Show when={(!receipt() && !inlineConfirm()) || showDetails()}>
        <div class="gift-dock-top">
          <CommerceTargetRail
            editorial
            account={props.account}
            rooms={props.rooms}
            targetRoomId={props.targetRoomId}
            composerRoomId={props.composerRoomId}
            targetRemoved={props.targetRemoved}
            balanceText={batteries() ? `¥${activeConfig()?.balanceCny}` : balanceText()}
            batteryBalance={batteries()}
            targetLocked={sending() || Boolean(desktopReview && confirmSnapshot())}
            hasDraft={roomId => Boolean(drafts()[superChatDraftKey(accountUid(), roomId)]?.text?.trim())}
            anchorName={activeConfig()?.anchorName}
            mode={session.mode}
            onSelectTarget={biliId => {
              if (biliId === props.targetRoomId && !props.targetRemoved) return
              setConfirmSnapshot(null)
              props.onSelectTarget(biliId)
            }}
          />
          <Show when={!receipt()}>
            <div class="sc-top-actions">
              <button
                type="button"
                class="icon-button commerce-mini-icon"
                aria-label="刷新醒目留言档位"
                title="刷新档位"
                disabled={loading() || submitting() || Boolean(desktopReview && confirmSnapshot())}
                onClick={() => { setReviewError(null); refresh() }}
              >
                <RefreshCw size={12} strokeWidth={1.9} class={loading() ? 'is-spinning' : undefined} />
              </button>
              <button
                type="button"
                class="icon-button commerce-close-btn"
                aria-label="关闭醒目留言面板"
                title="关闭"
                onClick={() => props.onClose()}
              >
                <X size={13} strokeWidth={1.9} />
              </button>
            </div>
          </Show>
        </div>
      </Show>

      <Show when={journalError()}>
        <div class="commerce-inline-banner is-error" role="alert">
          无法读取待核对记录，已阻止提交。
          <CommerceOrderLink openOfficialOrders={session.bridge?.openOfficialOrders} onError={setLoadError} />
        </div>
      </Show>
      <Show when={!receipt() && !inlineConfirm() && activeConfig()?.warning}>
        {warning => <div class="commerce-inline-banner" role="status">{warning()}</div>}
      </Show>
      <Show when={reviewError() ?? loadError()}>
        {err => <div class="commerce-inline-banner is-error" role="alert">{err()}</div>}
      </Show>

      {/* Recessed Glass Message Box (Clean — no duplicated payer header!) */}
      <Show when={!receipt() && !inlineConfirm()}>
        <div class={['sc-direct-card', tierToneClass()]} data-testid="sc-direct-card">
          <textarea
            ref={el => { textareaRef = el }}
            class="sc-direct-textarea"
            aria-label="醒目留言正文"
            title="预览 · 实际以平台审核为准"
            aria-invalid={capacity() > 1 ? 'true' : 'false'}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            placeholder="写下想对主播说的话…"
            value={confirmSnapshot()?.text ?? currentDraft().text}
            readonly={!currentDraftKey() || !editing() || submitting()}
            data-testid="sc-textarea"
            onInput={e => { if (editing()) patchDraft({ text: e.currentTarget.value }) }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={handleTextareaKeyDown}
          />

          <div class="sc-direct-foot">
            <div class="sc-direct-meta">
              <Show when={composing()}><span class="sc-ime">输入法组合中</span></Show>
              <Show when={editing() && !composing() && sentNotice()}>
                {order => (
                  <span role="status">
                    <button type="button" class="sc-sent-ok" data-testid="sc-sent-whisper"
                      title="查看本次回执" onClick={revisitReceipt}>
                      <Check size={11} aria-hidden="true" />¥{order().amount} 已通过并公开上屏
                    </button>
                  </span>
                )}
              </Show>
              <Show when={!composing() && !sentNotice()}>
                <Show
                  when={!validation().ok && !loadError() && !loading() && (currentDraft().text.length > 0
                    || !props.account.signedIn || props.targetRemoved || !canSend || activeConfig()?.sendDisabledReason
                    || activeTier()?.unavailableReason || !activeConfig()?.enabled || !activeTier())}
                  fallback={(
                    <span class="sc-draft-isolation-note" data-testid="sc-draft-isolation" role="status"
                      title={`草稿按 ${props.account.name} × ${props.targetRoomId ?? '--'} 独立保存。Enter 换行，⌘ / Ctrl + Enter 核对`}>
                      <Show when={returned()}>已取消，草稿已保留</Show>
                    </span>
                  )}
                >
                  <span class="gift-disclosure-error" role="status" data-testid="sc-block-reason">
                    {validation().ok ? '' : (validation() as { ok: false; reason: string }).reason}
                  </span>
                </Show>
              </Show>
            </div>
            <Show when={capacity() >= 0.85}>
              <span class={limitTone()}>{capacity() > 1 ? `超出 ${validation().textLength - activeTier()!.maxLength} 字` : '接近上限'}</span>
            </Show>
            <span
              class={['mono sc-count', limitTone()]}
              data-testid="sc-char-count"
            >
              {validation().textLength}/{activeTier()?.maxLength || '—'}
            </span>
          </div>
          <Show when={editing()}>
            <div class="sc-capacity" aria-hidden="true">
              <div class={limitTone()} style={{ transform: `scaleX(${Math.min(capacity(), 1)})` }} />
            </div>
          </Show>
        </div>
      </Show>

      {/* Tactile Mechanical Lever (拨杆) */}
      <Show when={editing()}>
        <div
          class="sc-lever-stage"
          role="radiogroup"
          aria-label="醒目留言金额档位"
          data-testid="sc-tier-rail"
          onKeyDown={navigateTiers}
        >
          <Show when={loading() && !activeConfig()}>
            <div class="sc-tier-loading" role="status" aria-label="正在读取可用档位">
              <For each={[1, 2, 3, 4, 5, 6]}>{() => <span />}</For>
            </div>
          </Show>
          <Show when={!loading() && activeConfig() && !tierCount()}>
            <span class="sc-tier-empty">暂无可选档位</span>
          </Show>
          <Show when={tierCount() > 0}>
            <div class="sc-lever-track-wrap">
              <div class="sc-lever-channel">
                <div class="sc-lever-fill" style={{ transform: `scaleX(${leverPosition()})` }} />
                <div
                  class="sc-lever-notches"
                  style={{ '--notch-edge': `${(100 / (tierCount() * 2)).toFixed(3)}%` }}
                  aria-hidden="true"
                >
                  <For each={displayTiers()}>{() => <i />}</For>
                </div>
              </div>
              <input
                type="range"
                class="sc-lever-input"
                min={0}
                max={Math.max(0, tierCount() - 1)}
                step={1}
                value={tierIndex()}
                disabled={loading() || tierCount() <= 1}
                aria-label="拨杆选择醒目留言档位"
                aria-valuetext={activeTier() ? `¥${activeTier()!.amount}` : '请选择档位'}
                tabindex={-1}
                onInput={e => {
                  const input = e.currentTarget
                  const next = displayTiers()[input.valueAsNumber]
                  // A native slider has already moved before input fires. Keep
                  // its position in sync with the only quote we can submit.
                  if (next && !next.unavailableReason && !loading()) selectTier(next)
                  else input.valueAsNumber = tierIndex()
                }}
              />
              <div class="sc-lever-handle" style={{ transform: `translate(calc(${leverPosition() * 100}cqi - 50%), -50%)` }} aria-hidden="true">
                <i /><i />
              </div>
            </div>
            <div class="sc-lever-stops" style={{ '--tier-count': String(tierCount()) }}>
              <For each={displayTiers()}>
                {tier => {
                  const selected = () => selectedTier(tier)
                  return (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={selected() ? 'true' : 'false'}
                      tabindex={tabTier()?.id === tier.id ? 0 : -1}
                      disabled={loading() || Boolean(tier.unavailableReason)}
                      class={['sc-lever-stop mono', `is-sc-${tier.visualTier}`,
                        { 'is-active': selected(), 'is-short': shortBalance(tier) }]}
                      title={tier.unavailableReason ?? `¥${tier.amount}（${formatBatteries(tier.amount)} 电池）· 预计 ${tier.durationLabel} · 最多 ${tier.maxLength} 字${shortBalance(tier) ? ' · 余额不足' : ''}`}
                      data-testid={`sc-tier-${tier.amount}`}
                      onClick={() => selectTier(tier)}
                    >
                      <span>{shortTierAmount(tier)}</span>
                      <span class="sr-only">{tier.unavailableReason ? '不可用' : tier.durationLabel}</span>
                    </button>
                  )
                }}
              </For>
            </div>
          </Show>
        </div>
      </Show>

      {/* Compact Lever Readout + Send CTA */}
      <Show when={editing()}>
        <div class="sc-footer-row">
          <div class="sc-selected-readout mono">
            <span class="sc-price-pill" data-testid="sc-preview-amount">
              {viewAmount() ? `¥${viewAmount()}` : '—'}
            </span>
            <span class="sc-readout-perk" data-testid="sc-duration-hint">
              <Show when={duration() && viewAmount()} fallback={loading() ? '读取档位…' : ''}>
                {duration()} · {formatBatteries(viewAmount()!)} 电池
              </Show>
            </span>
          </div>
          <button
            type="button"
            class="add-button commerce-primary-btn sc-send-btn"
            disabled={composing() || submitting() || loading() || !validation().ok}
            data-testid="sc-arm-btn"
            onClick={armConfirmation}
          >
            <span>{demo ? '模拟发送' : '发送'}</span>
            <svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M5 12h14" /><path d="m13 6 6 6-6 6" />
            </svg>
          </button>
        </div>
      </Show>

      <Show when={desktopReview && confirmSnapshot()}>
        <Portal>
          <div class="sc-review-backdrop" aria-hidden="true" onClick={() => backToDraft()} />
        </Portal>
      </Show>

      {/* Desktop Host Waiting Strip (when desktopReview owns the independent window) */}
      <Show when={desktopReview && confirmSnapshot()}>
        <div ref={focusStep} tabindex={-1}
          class={['commerce-confirm-bar', { 'is-stale': Boolean(staleConfirmReason()) }]}
          role="region" aria-label="发送醒目留言前核对" data-testid="sc-confirm-bar">
          <div class="commerce-confirm-summary">
            <Show when={staleConfirmReason()} fallback={<strong role="status">请在 DD 核对页确认本次消费</strong>}>
              {reason => <span class="commerce-stale-msg" role="alert" data-testid="sc-confirm-stale">
                <AlertTriangle size={14} aria-hidden="true" />{reason()}
              </span>}
            </Show>
          </div>
          <div class="commerce-confirm-actions">
            <button type="button" class="quiet-button" onClick={() => backToDraft()}>返回</button>
          </div>
        </div>
      </Show>

      {/* In-Page Decluttered Landscape Split Confirmation Panel (Demo / non-Tauri mode, exact twin of sc-review.html) */}
      <Show when={inlineConfirm() && confirmSnapshot()}>
        {snap => {
          const anchorName = () => activeConfig()?.anchorName ?? props.rooms.find(r => r.biliId === snap().roomId)?.name ?? snap().roomId
          const curBalBat = () => {
            const cny = activeConfig()?.balanceCny ?? snap().balance
            return cny != null && Number.isFinite(cny) ? Math.round(cny * 10) : null
          }
          const spendBat = () => Math.round(snap().amount * 10)
          const afterBat = () => {
            const cur = curBalBat()
            return cur != null ? Math.max(0, cur - spendBat()) : null
          }
          const spendPct = () => {
            const cur = curBalBat()
            if (!cur || cur <= 0) return 100
            return Math.min(96, Math.max(6, Math.round((spendBat() / cur) * 100)))
          }
          return (
            <div
              ref={focusStep}
              tabindex={-1}
              class={['sc-split-confirm', tierToneClass(), { 'is-stale': Boolean(staleConfirmReason()) }]}
              role="region"
              aria-label="发送醒目留言前核对"
              data-testid="sc-confirm-bar"
            >
              <div class="sc-split-left">
                <div class="sc-split-to-head">
                  <span class="sc-art-to"><ArtToMark /></span>
                  <div class="sc-split-liver">
                    <span class="sc-liver-avatar is-lg" aria-hidden="true">{Array.from(anchorName())[0] ?? '·'}</span>
                    <div class="sc-split-liver-meta">
                      <bdi class="sc-split-liver-name">{anchorName()}</bdi>
                      <div class="sc-split-liver-ids mono">
                        <Show when={snap().anchorUid}>
                          <span>{snap().anchorUid}</span>
                          <span class="sc-split-sep" aria-hidden="true">·</span>
                        </Show>
                        <span class="sc-split-room">
                          # {snap().roomId}
                          <Show when={snap().canonicalRoomId && snap().canonicalRoomId !== snap().roomId}>
                            {' '}→ {snap().canonicalRoomId}
                          </Show>
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                <div class="sc-split-quote">
                  <p dir="auto">{snap().text}</p>
                  <div class="sc-split-quote-foot mono">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                      <circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" />
                    </svg>
                    <span>{formatDurationFull(snap().tier.durationLabel)}</span>
                  </div>
                </div>

                <div class="sc-split-payer">
                  <span class="sc-split-payer-who">
                    <span class="sc-identity-avatar" aria-hidden="true">
                      <Show when={props.account.avatar} fallback={Array.from(props.account.name)[0] ?? '·'}>
                        {src => <img src={src()} alt="" referrerpolicy="no-referrer" />}
                      </Show>
                    </span>
                    <bdi title={props.account.name}>{props.account.name}</bdi>
                  </span>
                  <span class="sc-split-payer-uid mono">{props.account.uid}</span>
                </div>
              </div>

              <div class={['sc-split-right', { 'is-demo': demo }]}>
                <div class="sc-split-top">
                  <span class="sc-split-shield" title={demo ? '本地模拟，不会真实发送或扣费' : 'DD 受信确认'}>
                    <Shield size={13.5} aria-hidden="true" />
                    <Show when={demo}><span class="sc-split-demo-chip">模拟 · 不扣费</span></Show>
                  </span>
                  <button
                    type="button"
                    class="icon-button commerce-mini-icon"
                    aria-label="刷新醒目留言档位"
                    title="刷新档位"
                    disabled={loading() || submitting()}
                    onClick={() => { setReviewError(null); refresh() }}
                  >
                    <RefreshCw size={11.5} strokeWidth={1.9} class={loading() ? 'is-spinning' : undefined} />
                  </button>
                </div>

                <Show when={staleConfirmReason()}>
                  {reason => (
                    <span class="commerce-stale-msg sc-split-alert" role="alert" data-testid="sc-confirm-stale">
                      <AlertTriangle size={13} aria-hidden="true" />{reason()}
                    </span>
                  )}
                </Show>

                <div class="sc-split-billing mono">
                  <div class="sc-split-price-row">
                    <strong class="sc-split-price">¥{snap().amount}</strong>
                    <span class="sc-split-bat">
                      <Zap size={11.5} aria-hidden="true" />{formatBatteries(snap().amount)}
                    </span>
                  </div>
                  <Show when={curBalBat() != null}>
                    <div class="sc-split-wallet">
                      <div class="sc-split-bar">
                        <span class="sc-split-bar-spend" style={{ width: `${spendPct()}%` }} />
                        <span class="sc-split-bar-remain" />
                      </div>
                      <div class="sc-split-bal-line">
                        {curBalBat()!.toLocaleString('zh-CN')} → <strong>{afterBat()!.toLocaleString('zh-CN')}</strong>
                      </div>
                    </div>
                  </Show>
                </div>

                <div class="sc-split-actions">
                  <button
                    type="button"
                    class="add-button commerce-primary-btn"
                    disabled={submitting() || Boolean(staleConfirmReason())}
                    data-testid="sc-commit-btn"
                    onClick={event => { if (event.detail <= 1) void commitSuperChat(snap(), snap().quoteVersion) }}
                  >
                    {demo ? '模拟提交' : '确认支付'}
                  </button>
                  <button type="button" class="quiet-button sc-split-cancel" onClick={() => backToDraft()}>
                    {staleConfirmReason() ? '返回重核' : '返回'}
                  </button>
                </div>
              </div>
            </div>
          )
        }}
      </Show>

      {/* Post-Confirm Effort Milestone Progress Capsule */}
      <Show when={receipt()}>
        {cur => {
          const orderLabel = () => demo ? '模拟单号 ' + cur().orderId : orderReference(cur())
          const status = () => sending() ? 'submitting' : cur().status
          const title = () => sending() ? '正在提交' : submitting() ? '正在查询原单'
            : demo ? cur().status === 'displaying' ? '模拟展示中' : '模拟审核中'
            : superChatReceiptTitle(cur())
          const hint = () => {
            if (demo) return '未真实发送或扣费'
            if (sending() || isLockedByPendingOrder()) return '已锁定原单，勿重发'
            if (cur().status === 'revise_required') return '原稿已保留'
            if (cur().status === 'rejected' || cur().status === 'recalled') return '以官方账单为准'
            return `${cur().roomName} · ${cur().durationLabel}`
          }
          const backToEditor = () => {
            setShowDetails(false)
            setReceipt(null)
            queueMicrotask(() => textareaRef?.focus())
          }
          return (
            <div ref={focusStep} tabindex={-1} class="sc-lifecycle-box" role="status"
              data-testid="sc-lifecycle-box" data-sc-status={status()}>
              <div class="sc-receipt-heading">
                <strong>
                  <Show when={submitting()} fallback={<i aria-hidden="true" />}>
                    <Loader2 size={13} class="is-spinning" aria-hidden="true" />
                  </Show>
                  {title()}
                </strong>
                <span class={['sc-receipt-amount mono', tierToneClass()]} data-testid="sc-preview-amount"
                  ref={el => { receiptAmount = el }}>¥{cur().amount}</span>
                <button type="button" class="sc-order-id mono" disabled={sending()}
                  title={`${orderLabel()} · 查看回执`} aria-expanded={showDetails() ? 'true' : 'false'}
                  onClick={() => setShowDetails(prev => !prev)}>
                  <span class="sr-only">{orderLabel()}</span>
                  <span aria-hidden="true">#{cur().orderId}</span>
                </button>
                <button type="button" class="icon-button commerce-close-btn" aria-label="关闭醒目留言面板"
                  title="关闭" onClick={() => props.onClose()}>
                  <X size={12} strokeWidth={1.9} />
                </button>
              </div>
              <div class="sc-stages-grid" aria-label="醒目留言四段状态">
                <For each={['submit', 'charge', 'audit', 'display'] as const}>
                  {(step, i) => {
                    const stage = () => sending() ? submittingStages[step] : cur().stages[step]
                    const label = () => ['提交', demo ? '模拟消耗' : '扣费', '审核', '展示'][i()]
                    const state = () => {
                      if (step === 'charge' && status() === 'uncertain' && stage().state !== 'done') return 'error'
                      if (step === 'display' && stage().state === 'active') return 'done'
                      return stage().state
                    }
                    return (
                      <div class={`sc-stage-node is-${state()}`} data-testid={`sc-stage-${step}`}
                        title={`${label()} · ${stage().label}`}>
                        <span class="sc-stage-track" aria-hidden="true" />
                        <div>
                          <Show when={state() === 'done'}><Check size={11} aria-hidden="true" /></Show>
                          <Show when={state() === 'warn'}><AlertTriangle size={11} aria-hidden="true" /></Show>
                          <Show when={state() === 'error'}><X size={11} aria-hidden="true" /></Show>
                          <span class="sr-only">{label()} </span><span class="sc-stage-fact">{stage().label}</span>
                        </div>
                      </div>
                    )
                  }}
                </For>
              </div>
              <Show when={!sending() && showDetails()}>
                <div class="sc-receipt-detail">
                  <bdi>{orderLabel()}</bdi>
                  <span><bdi>{cur().roomName}</bdi> · #{cur().roomId} · {cur().durationLabel}</span>
                  <blockquote dir="auto">{cur().text}</blockquote>
                  <p>{cur().message}</p>
                </div>
              </Show>
              <div class="sc-receipt-foot">
                <span class="sc-receipt-hint" title={hint()}>{hint()}</span>
                <div class="commerce-receipt-actions" ref={el => { receiptActions = el }}>
                  <Show when={!demo && !sending()}>
                    <CommerceOrderLink openOfficialOrders={session.bridge?.openOfficialOrders} onError={setLoadError} />
                  </Show>
                  <Show when={!sending() && (isLockedByPendingOrder() || (!demo && ['displaying', 'display_ended', 'recalled'].includes(cur().status)))}>
                    <button type="button"
                      class={isLockedByPendingOrder() && canQuery ? 'add-button commerce-primary-btn' : 'quiet-button'}
                      disabled={submitting() || !canQuery}
                      title={canQuery ? undefined : '当前连接不支持核对回执，请前往官方核对。'}
                      data-testid="sc-query-order-btn" onClick={() => void refreshPendingOrder()}>
                      {!canQuery ? '暂不能核验' : submitting() ? '核验中…' : demo ? '模拟核验' : '查询原单'}
                    </button>
                  </Show>
                  <Show when={sending()}>
                    <button type="button" class="quiet-button" disabled>等待原单回执…</button>
                  </Show>
                  <Show when={cur().status === 'revise_required'}>
                    <button type="button" class="add-button commerce-primary-btn" data-testid="sc-revise-btn"
                      onClick={backToEditor}>改稿</button>
                  </Show>
                  <Show when={['rejected', 'displaying', 'display_ended', 'recalled'].includes(cur().status)}>
                    <button type="button" class="add-button commerce-primary-btn" disabled={submitting()}
                      data-testid="sc-receipt-dismiss" onClick={backToEditor}>
                      {cur().status === 'rejected' ? '重新编辑' : '返回发送'}
                    </button>
                  </Show>
                </div>
              </div>
            </div>
          )
        }}
      </Show>
    </section>
  )
}
