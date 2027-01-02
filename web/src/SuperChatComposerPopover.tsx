import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js'
import { AlertTriangle, Check, ChevronDown, ExternalLink, Lock, RefreshCw, X } from './icons.tsx'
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
import { deliveredDuringReview, matches, superChatOrders } from './commerce-orders.ts'
import { orderReference } from './CommerceTargetRail.tsx'
import { useCommerceContext, useConfirmationGuard, type CommercePanelProps, type ConfirmationIdentity } from './use-commerce-context.ts'
import {
  applyLeverBounds,
  computeStretchTarget,
  findNearestAvailableTierIndex,
  formatScDurationFull,
  formatScTierStop,
  projectLeverIndex,
  resolveScVisualTier,
  stepSpring1D,
  stopRatio,
} from './sc-panel-model.ts'

type Review = SuperChatConfirmationSnapshot & ConfirmationIdentity & {
  clientRequestId: string
  tier: SuperChatTierOption
}

function orderRequest(snap: Review, quoteVersion: string): SendSuperChatRequest {
  const { clientRequestId, roomId, accountUid, tierId, amount, text } = snap
  return { clientRequestId, roomId, accountUid, tierId, amount, text, quoteVersion }
}

const batteryFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const formatBatteries = (amount: number) => batteryFormatter.format(amount * 10)
const CONFIRM_ARM_SETTLE_MS = 260

export function SuperChatComposerPopover(props: CommercePanelProps) {
  const session = openCommerceSession()
  const demo = session.mode === 'demo'
  const [journalError, setJournalError] = createSignal(false)
  const canQuery = demo || typeof session.bridge?.querySuperChatOrder === 'function'
  const canSend = demo || typeof session.bridge?.sendSuperChat === 'function'

  const [drafts, setDrafts] = createSignal<Record<string, SuperChatDraftEntry>>(loadSuperChatDrafts(session.mode))
  const [confirmSnapshot, setConfirmSnapshot] = createSignal<Review | null>(null)
  const [confirmReady, setConfirmReady] = createSignal(false)
  const [reviewError, setReviewError] = createSignal<string | null>(null)
  const [composing, setComposing] = createSignal(false)
  const [observedRequest, setObservedRequest] = createSignal<string>()
  const [sentNotice, setSentNotice] = createSignal<SuperChatOrderReceipt | null>(null)
  const [autoLockNotice, setAutoLockNotice] = createSignal<string | null>(null)
  const [submitting, setSubmitting] = createSignal(false)
  const [sending, setSending] = createSignal(false)
  const [showDetails, setShowDetails] = createSignal(false)
  const [receiptActions, setReceiptActions] = createSignal(false)
  const [receipt, setReceipt] = createSignal<SuperChatOrderReceipt | null>(null)
  const [roomMenuOpen, setRoomMenuOpen] = createSignal(false)

  // Liquid expand/contract entrance states
  const [entered, setEntered] = createSignal(false)
  const [sweeping, setSweeping] = createSignal(false)

  // Apple Fluid Liquid Glass lever visual states
  const [dragging, setDragging] = createSignal(false)
  const [leverPos, setLeverPos] = createSignal(0.5)

  let rootRef: HTMLElement | undefined
  let targetWrapRef: HTMLDivElement | undefined
  let targetBtnRef: HTMLButtonElement | undefined
  let textareaRef: HTMLTextAreaElement | undefined
  let confirmBarRef: HTMLDivElement | undefined
  let orbitalOriginRef: HTMLDivElement | undefined
  let trackRef: HTMLDivElement | undefined
  let railRef: HTMLDivElement | undefined
  let fillRef: HTMLDivElement | undefined
  let thumbRef: HTMLDivElement | undefined

  let sentNoticeTimer: ReturnType<typeof setTimeout> | undefined
  let autoLockTimer: ReturnType<typeof setTimeout> | undefined
  let confirmReadyTimer: ReturnType<typeof setTimeout> | undefined
  let sweepTimer: ReturnType<typeof setTimeout> | undefined
  let receiptTimer: ReturnType<typeof setTimeout> | undefined
  let deliveredRequestId: string | undefined
  let landedRequestId: string | undefined

  // Real-time rAF spring physics mutable state (zero solid signal churn at 120Hz)
  let physPos = 0.5
  let physVel = 0
  let physTarget = 0.5
  let physStretch = 1
  let physStretchVel = 0
  let lastPointerX = 0
  let lastPointerT = 0
  let pointerVel = 0
  let rafId: number | null = null
  let lastFrame = 0

  function stopLeverRaf() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId)
      rafId = null
      lastFrame = 0
    }
  }

  onCleanup(() => {
    stopLeverRaf()
    clearTimeout(sentNoticeTimer)
    clearTimeout(autoLockTimer)
    clearTimeout(confirmReadyTimer)
    clearTimeout(sweepTimer)
    clearTimeout(receiptTimer)
  })

  // Compute exact clip-path droplet origin from bottom SC button
  function syncLiquidClip() {
    const btn = props.anchorButtonRef?.()
    if (!rootRef || !btn) return
    const pRect = rootRef.getBoundingClientRect()
    const bRect = btn.getBoundingClientRect()
    if (!pRect.width || !bRect.width) return
    const W = pRect.width
    const H = pRect.height || 294
    const btnCx = bRect.left + bRect.width / 2
    const btnCy = bRect.top + bRect.height / 2
    const dropW = 36
    const dropH = 34
    const localX = Math.max(dropW / 2, Math.min(W - dropW / 2, btnCx - pRect.left))
    const leftPx = Math.max(0, localX - dropW / 2)
    const rightPx = Math.max(0, W - (localX + dropW / 2))
    const topPx = Math.max(0, H - dropH)
    const shiftX = Math.round((btnCx - (pRect.left + localX)) * 0.75)
    const shiftY = Math.round(btnCy - (pRect.bottom - dropH / 2))
    rootRef.style.setProperty('--sc-clip-closed', `inset(${topPx.toFixed(1)}px ${rightPx.toFixed(1)}px 0px ${leftPx.toFixed(1)}px round 18px)`)
    rootRef.style.setProperty('--sc-shift-x', `${shiftX}px`)
    rootRef.style.setProperty('--sc-shift-y', `${shiftY}px`)
  }

  createEffect(() => true, () => {
    syncLiquidClip()
    setSweeping(true)
    const raf1 = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        setEntered(true)
        paintLeverFrame()
      })
    })
    sweepTimer = setTimeout(() => setSweeping(false), 450)
    return () => cancelAnimationFrame(raf1)
  })

  function showSentWhisper(order: SuperChatOrderReceipt) {
    clearTimeout(sentNoticeTimer)
    landedRequestId = order.clientRequestId
    setSentNotice(order)
    sentNoticeTimer = setTimeout(() => setSentNotice(null), 4000)
  }

  function revisitReceipt() {
    const order = sentNotice()
    if (!order || order.accountUid !== accountUid() || order.roomId !== props.targetRoomId
      || receipt() || submitting() || confirmSnapshot()) return
    setSentNotice(null)
    setReceiptActions(true)
    setShowDetails(true)
    setReceipt(order)
  }

  // Repeat queries for the same message must not replay its flight.
  // Once the matching public SC card lands and finishes its flight, close the loop cleanly.
  const displayedId = createMemo(() => demo ? undefined : displayedMessageId(receipt()))
  createEffect(displayedId, id => {
    const order = untrack(receipt)
    if (id && orbitalOriginRef && order && order.clientRequestId !== landedRequestId) {
      const observed = () => setObservedRequest(order.clientRequestId)
      return markOpenReceipt(id, order, orbitalOriginRef, props.account.name, observed, () => finishPublicReceipt(order))
    }
  })

  function finishPublicReceipt(order: SuperChatOrderReceipt) {
    const current = receipt()
    if (!current || current.clientRequestId !== order.clientRequestId || !displayedMessageId(current)
      || current.clientRequestId === landedRequestId || showDetails() || submitting()
      || current.accountUid !== accountUid() || current.roomId !== props.targetRoomId) return
    setReceipt(null)
    showSentWhisper(current)
  }

  // A hidden, expired or displaced card has no animation completion callback.
  createEffect(
    () => ({ cur: receipt(), observed: observedRequest(), busy: submitting(), details: showDetails() }),
    ({ cur, observed, busy, details }) => {
      if (!cur || cur.clientRequestId !== observed || busy || details || cur.clientRequestId === landedRequestId) return
      const timer = setTimeout(() => finishPublicReceipt(cur), 1650)
      return () => clearTimeout(timer)
    },
  )

  // A payment receipt can arrive without the corresponding public event.
  // Keep the original order accessible even if that room's feed is offline.
  createEffect(
    () => ({ cur: receipt(), details: showDetails(), busy: submitting() }),
    ({ cur, details, busy }) => {
      clearTimeout(receiptTimer)
      if (!cur) setReceiptActions(false)
      if (!cur || details || busy || receiptActions()) return
      if (cur.status !== 'displaying' && cur.status !== 'display_ended') return
      if (!demo) {
        if (cur.status === 'display_ended' || !displayedMessageId(cur) || cur.clientRequestId === landedRequestId) {
          setReceiptActions(true)
          return
        }
        receiptTimer = setTimeout(() => {
          if (receipt() === cur && !submitting()) setReceiptActions(true)
        }, 3000)
        return
      }
      if (cur.clientRequestId === landedRequestId) return
      const reduced = typeof window !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
      receiptTimer = setTimeout(() => {
        const latest = receipt()
        if (!latest || latest.clientRequestId !== cur.clientRequestId || showDetails() || submitting()) return
        setReceipt(null)
        showSentWhisper(latest)
      }, reduced ? 280 : 1200)
    },
  )

  const { uid: accountUid, roomPresent, loading, loadError, setLoadError, refresh, data: activeConfig } = useCommerceContext(
    props, session, fetchSuperChatConfig,
    () => {
      setConfirmSnapshot(null)
      setConfirmReady(false)
      setReviewError(null)
      setSentNotice(null)
      setAutoLockNotice(null)
      setDragging(false)
      setComposing(false)
      stopLeverRaf()
    },
    data => {
      const previous = data.lastDisplayedOrder
      if (previous && previous.accountUid === accountUid() && previous.roomId === props.targetRoomId
        && !receipt() && !submitting() && !confirmSnapshot() && deliveredDuringReview(previous)
        && currentDraft().updatedAt <= (previous.firstCheckedAt ?? previous.updatedAt)
        && currentDraft().text.trim() === previous.text) {
        patchDraftForKey(currentDraftKey(), { text: '' })
      }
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

  function patchDraft(patch: Partial<SuperChatDraftEntry>, keepConfirm = false) {
    if (!keepConfirm) {
      setConfirmSnapshot(null)
      setConfirmReady(false)
    }
    setReviewError(null)
    if (sentNotice()) {
      clearTimeout(sentNoticeTimer)
      setSentNotice(null)
    }
    patchDraftForKey(currentDraftKey(), patch)
  }

  // Reopening a panel reattaches to the original request, including its late result.
  createEffect(
    () => ({ uid: accountUid(), roomId: props.targetRoomId }),
    ({ uid, roomId }) => {
      setConfirmSnapshot(null)
      setConfirmReady(false)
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
        if (deliveredRequestId !== next.clientRequestId
          && (deliveredDuringReview(next) || next.status === 'displaying' || next.status === 'display_ended')) {
          // A subsequent read of the old order must not erase a new identical draft.
          deliveredRequestId = next.clientRequestId
          if (currentDraft().text.trim() === next.text && currentDraft().updatedAt <= (next.firstCheckedAt ?? next.updatedAt)) {
            patchDraftForKey(superChatDraftKey(uid, roomId), { text: '' })
          }
        }
        refresh()
      })
    },
  )

  const displayTiers = createMemo(() => activeConfig()?.tiers ?? [])
  const activeTier = createMemo<SuperChatTierOption | undefined>(() => {
    const tiers = displayTiers()
    if (!tiers.length) return undefined
    const chosenId = currentDraft().tierId
    return chosenId ? tiers.find(t => t.id === chosenId) : tiers.find(t => !t.unavailableReason) ?? tiers[0]
  })
  const selectedTier = (tier: SuperChatTierOption) => tier === activeTier()
  const tierIndex = createMemo(() => {
    const idx = displayTiers().findIndex(selectedTier)
    return idx >= 0 ? idx : 0
  })

  // Keep physical lever synced whenever tier list or selected tier changes externally
  createEffect(
    () => ({ count: displayTiers().length, idx: tierIndex() }),
    ({ count, idx }) => {
      if (count <= 0 || dragging()) return
      const target = stopRatio(idx, count)
      if (Math.abs(physTarget - target) > 0.0005 || Math.abs(physPos - target) > 0.0005) {
        physTarget = target
        if (typeof window !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches) {
          physPos = target
          physVel = 0
          physStretch = 1
          physStretchVel = 0
          setLeverPos(target)
          paintLeverFrame()
        } else {
          ensureLeverPhysics()
        }
      } else {
        physPos = target
        setLeverPos(target)
        requestAnimationFrame(paintLeverFrame)
      }
    },
  )

  function paintLeverFrame() {
    if (!trackRef || !thumbRef || !fillRef) return
    const w = trackRef.clientWidth
    const pos = physPos
    const clampedFill = Math.max(0, Math.min(1, pos))
    fillRef.style.transform = `scaleX(${clampedFill.toFixed(4)})`
    const sx = physStretch
    const sy = 1 / Math.sqrt(Math.max(0.7, sx))
    if (w > 0) {
      const px = pos * w
      thumbRef.style.left = '0px'
      thumbRef.style.transform = `translate3d(${px.toFixed(2)}px, -50%, 0) translateX(-50%) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`
    } else {
      thumbRef.style.left = `${(pos * 100).toFixed(2)}%`
      thumbRef.style.transform = `translate(-50%, -50%) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`
    }
    if (railRef) {
      const count = displayTiers().length
      const minR = stopRatio(0, Math.max(1, count))
      const maxR = stopRatio(Math.max(0, count - 1), Math.max(1, count))
      const overL = pos < minR ? minR - pos : 0
      const overR = pos > maxR ? pos - maxR : 0
      const over = overL || overR
      railRef.style.transform = `translateX(${((overR - overL) * 14).toFixed(2)}px) scaleX(${(1 + over * 0.45).toFixed(4)})`
    }
  }

  function stepLeverFrame(now: number) {
    if (!lastFrame) lastFrame = now
    const dt = Math.min(0.032, (now - lastFrame) / 1000)
    lastFrame = now
    const isDrag = dragging()
    const nextPos = stepSpring1D({ pos: physPos, vel: physVel }, physTarget, dt, isDrag ? 0.105 : 0.34, isDrag ? 0 : 0.15)
    physPos = nextPos.pos
    physVel = nextPos.vel

    const stretchTarget = computeStretchTarget(physVel, isDrag)
    const nextStretch = stepSpring1D({ pos: physStretch, vel: physStretchVel }, stretchTarget, dt, 0.24, 0.28)
    physStretch = nextStretch.pos
    physStretchVel = nextStretch.vel

    setLeverPos(physPos)
    paintLeverFrame()

    if (isDrag) {
      const tiers = displayTiers()
      const idx = findNearestAvailableTierIndex(physPos, tiers, tierIndex())
      const near = tiers[idx]
      if (near && !near.unavailableReason && currentDraft().tierId !== near.id) {
        patchDraft({ tierId: near.id }, Boolean(confirmSnapshot()))
      }
    }

    const settled = !isDrag
      && Math.abs(physPos - physTarget) < 0.0004
      && Math.abs(physVel) < 0.002
      && Math.abs(physStretch - 1) < 0.001
      && Math.abs(physStretchVel) < 0.005

    if (settled) {
      physPos = physTarget
      physVel = 0
      physStretch = 1
      physStretchVel = 0
      setLeverPos(physPos)
      paintLeverFrame()
      rafId = null
      lastFrame = 0
      return
    }
    rafId = requestAnimationFrame(stepLeverFrame)
  }

  function ensureLeverPhysics() {
    if (rafId === null) {
      lastFrame = 0
      rafId = requestAnimationFrame(stepLeverFrame)
    }
  }

  function selectTier(tier: SuperChatTierOption) {
    if (receipt() || loading() || tier.unavailableReason) return
    if (currentDraft().tierId !== tier.id) {
      const hadConfirm = Boolean(confirmSnapshot())
      patchDraft({ tierId: tier.id }, false)
      if (hadConfirm) {
        queueMicrotask(() => armConfirmation(true))
      }
    }
  }

  const validation = createMemo(() => {
    const cfg = activeConfig()
    if (!cfg || cfg.error) {
      return {
        ok: false as const,
        reason: props.account.reason ?? loadError() ?? (loading() ? '正在读取档位…' : '档位尚未就绪'),
        textLength: currentDraft().text.trim().length,
      }
    }
    const reason = !cfg.enabled ? cfg.disabledReason ?? '当前直播间未开启醒目留言。'
      : cfg.sendDisabledReason ?? (!canSend ? '当前连接仅支持浏览档位，暂不能发送醒目留言。'
        : currentDraft().tierId && !activeTier() ? '所选档位已不可用，请重新选择。' : null)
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

  const batteries = createMemo(() => {
    const amount = activeConfig()?.balanceCny
    return props.account.signedIn && amount != null && Number.isFinite(amount)
      ? Math.round(amount * 10)
      : null
  })

  const isLockedByPendingOrder = createMemo(() => {
    const cur = receipt()
    return Boolean(cur && ((cur.status === 'auditing' && !deliveredDuringReview(cur)) || cur.status === 'uncertain'))
  })

  function armConfirmation(updatingTier = false) {
    if (composing() || submitting() || loading() || receipt()) return
    if (confirmSnapshot() && !updatingTier) {
      closeConfirmStage()
      return
    }
    const tier = activeTier()
    if (!tier || !props.targetRoomId || !validation().ok || isLockedByPendingOrder()) return
    const quote = activeConfig()
    if (!quote || !isCommerceSessionCurrent(session)) {
      setReviewError('消费连接已变化，请重新打开面板。')
      return
    }
    setRoomMenuOpen(false)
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
    clearTimeout(confirmReadyTimer)
    setConfirmReady(false)
    confirmReadyTimer = setTimeout(() => setConfirmReady(true), CONFIRM_ARM_SETTLE_MS)
    if (!updatingTier) queueMicrotask(() => confirmBarRef?.focus({ preventScroll: true }))
  }

  function closeConfirmStage() {
    clearTimeout(confirmReadyTimer)
    setConfirmSnapshot(null)
    setConfirmReady(false)
    setReviewError(null)
    queueMicrotask(() => textareaRef?.focus({ preventScroll: true }))
  }

  async function commitSuperChat(snap: Review) {
    if (dragging() || submitting() || !confirmReady() || snap !== confirmSnapshot() || !props.targetRoomId) return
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
    setConfirmReady(false)
    setReviewError(null)
    try {
      await superChatOrders.run(session.mode, 'submit', uncertain, () =>
        submitSuperChatOrder(orderRequest(snap, snap.quoteVersion), { roomName, tier }, session))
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
    } catch {
      setLoadError('无法核对回执，请稍后重试。')
    }
  }

  // Only retry reads of a paid platform order. Bound attempts by request,
  // suspend while inspecting details, and never issue a purchase on a timer.
  let pollingId = ''
  let attempts = 0
  createEffect(
    () => ({ cur: receipt(), busy: submitting(), details: showDetails(), room: props.targetRoomId, uid: accountUid() }),
    ({ cur, busy, details, room, uid }) => {
      if (!cur || demo || !canQuery || busy || details || cur.status !== 'auditing'
        || cur.roomId !== room || cur.accountUid !== uid || cur.stages.charge.state !== 'done'
        || cur.orderId === cur.clientRequestId || deliveredDuringReview(cur)) return
      if (pollingId !== cur.clientRequestId) {
        pollingId = cur.clientRequestId
        attempts = 0
      }
      const delay = [900, 2000, 5000][attempts]
      if (!delay) return
      const timer = setTimeout(() => {
        if (receipt() !== cur || submitting() || showDetails()) return
        attempts++
        void refreshPendingOrder()
      }, delay)
      return () => clearTimeout(timer)
    },
  )

  // A final audit read is passive. Never re-open an order or touch the draft
  // when a reply arrives after dismissal, navigation or a newer submission.
  let checkedRequest = ''
  createEffect(
    () => ({ order: receipt() ?? sentNotice(), busy: submitting(), details: showDetails(), room: props.targetRoomId, uid: accountUid() }),
    ({ order, busy, details, room, uid }) => {
      if (!order || demo || !canQuery || busy || details || !deliveredDuringReview(order)
        || order.roomId !== room || order.accountUid !== uid || checkedRequest === order.clientRequestId) return
      let cancelled = false
      const timer = setTimeout(async () => {
        if (!isCommerceSessionCurrent(session)) return
        checkedRequest = order.clientRequestId
        try {
          const next = await querySuperChatOrderStatus(order.orderId, order.roomId, order.accountUid, session)
          if (cancelled || !isCommerceSessionCurrent(session) || !next || !matches(order, next)
            || !(deliveredDuringReview(next) || ['displaying', 'display_ended', 'recalled'].includes(next.status))) return
          if (receipt() === order) setReceipt(next)
          else if (sentNotice() === order) setSentNotice(next)
        } catch { /* The original receipt remains available. */ }
      }, 2100)
      return () => { cancelled = true; clearTimeout(timer) }
    },
  )

  function handleTextareaKeyDown(event: KeyboardEvent) {
    if (composing() && event.key === 'Escape') event.stopPropagation()
    if (event.isComposing || event.repeat || event.keyCode === 229) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      armConfirmation()
    }
  }

  function navigateTiers(event: KeyboardEvent & { currentTarget: HTMLElement }) {
    const keys = ['ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight', 'Home', 'End']
    if (event.isComposing || !keys.includes(event.key)) return
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
    if (!buttons.length) return
    const index = event.target instanceof HTMLButtonElement
      ? buttons.indexOf(event.target)
      : buttons.findIndex(b => b.getAttribute('aria-checked') === 'true')
    const cur = index >= 0 ? index : 0
    event.preventDefault()
    event.stopPropagation()
    const offset = ['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1 : 1
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (cur + offset + buttons.length) % buttons.length
    buttons[next].focus()
    buttons[next].click()
  }

  // Outside click closes room menu
  const handleOutsidePointer = (event: PointerEvent) => {
    if (!roomMenuOpen()) return
    const target = event.target as Node | null
    if (targetWrapRef && target && !targetWrapRef.contains(target)) {
      setRoomMenuOpen(false)
    }
  }
  window.addEventListener('pointerdown', handleOutsidePointer, true)
  onCleanup(() => window.removeEventListener('pointerdown', handleOutsidePointer, true))

  // Layered Escape: Room Menu -> Right Confirm Stage -> Close Panel
  const handleGlobalKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
    if (roomMenuOpen()) {
      event.preventDefault()
      event.stopPropagation()
      setRoomMenuOpen(false)
      targetBtnRef?.focus({ preventScroll: true })
      return
    }
    if (confirmSnapshot()) {
      event.preventDefault()
      event.stopPropagation()
      closeConfirmStage()
      return
    }
  }
  window.addEventListener('keydown', handleGlobalKeyDown, true)
  onCleanup(() => window.removeEventListener('keydown', handleGlobalKeyDown, true))

  // Pointer drag handlers for Apple Fluid Liquid Glass lever
  function ratioFromClientX(clientX: number) {
    if (!trackRef) return 0.5
    const rect = trackRef.getBoundingClientRect()
    if (!rect.width) return 0.5
    const raw = (clientX - rect.left) / rect.width
    return applyLeverBounds(raw, displayTiers().length)
  }

  let leverDrag: { pointerId: number; config: ReturnType<typeof activeConfig>; review: Review | null } | null = null
  function onLeverPointerDown(e: PointerEvent) {
    if (dragging() || !e.isPrimary || e.button !== 0) return
    if (loading() || displayTiers().length <= 1 || receipt() || submitting()) return
    e.preventDefault()
    leverDrag = { pointerId: e.pointerId, config: activeConfig(), review: staleConfirmReason() ? null : confirmSnapshot() }
    trackRef?.setPointerCapture(e.pointerId)
    setDragging(true)
    physTarget = ratioFromClientX(e.clientX)
    lastPointerX = e.clientX
    lastPointerT = performance.now()
    pointerVel = 0
    ensureLeverPhysics()
  }

  function onLeverPointerMove(e: PointerEvent) {
    if (!dragging() || !trackRef || leverDrag?.pointerId !== e.pointerId) return
    const now = performance.now()
    const rect = trackRef.getBoundingClientRect()
    const dt = Math.max(0.004, (now - lastPointerT) / 1000)
    const instVel = rect.width ? ((e.clientX - lastPointerX) / rect.width) / dt : 0
    pointerVel = pointerVel * 0.45 + instVel * 0.55
    lastPointerX = e.clientX
    lastPointerT = now
    physTarget = ratioFromClientX(e.clientX)
    ensureLeverPhysics()
  }

  function onLeverPointerRelease(event: PointerEvent) {
    if (!dragging() || leverDrag?.pointerId !== event.pointerId) return
    const drag = leverDrag
    leverDrag = null
    setDragging(false)
    const tiers = displayTiers()
    if (!tiers.length || loading() || drag.config !== activeConfig() || event.type !== 'pointerup') {
      if (confirmSnapshot()) closeConfirmStage()
      return
    }
    const decayVel = (performance.now() - lastPointerT) > 65 ? 0 : pointerVel
    // A tap can end before the first spring frame. Use the release position
    // for the choice, leaving the spring to animate the thumb only.
    const idx = projectLeverIndex(ratioFromClientX(event.clientX), decayVel, tiers, tierIndex())
    const snapped = stopRatio(idx, tiers.length)
    physTarget = snapped
    physVel = Math.max(-4.5, Math.min(4.5, decayVel * 0.85))
    const chosen = tiers[idx]
    if (chosen && !chosen.unavailableReason && currentDraft().tierId !== chosen.id) {
      patchDraft({ tierId: chosen.id }, Boolean(confirmSnapshot()))
    }
    // Slow drags can have updated the preview several frames before release.
    if (drag.review && drag.review === confirmSnapshot()) {
      setConfirmReady(false)
      queueMicrotask(() => {
        if (drag.review === confirmSnapshot() && drag.config === activeConfig()) armConfirmation(true)
      })
    }
    ensureLeverPhysics()
  }

  // Target room header helpers (aligned with GiftDockPopover)
  const targetRoom = createMemo(() => props.rooms.find(r => r.biliId === props.targetRoomId))
  const duplicateNames = createMemo(() => {
    const counts = new Map<string, number>()
    for (const r of props.rooms) counts.set(r.name, (counts.get(r.name) ?? 0) + 1)
    return counts
  })
  const targetName = createMemo(() => {
    const r = targetRoom()
    if (r?.live === false) return '已下播'
    if (props.targetRemoved || !props.targetRoomId) return '请重新选房'
    return activeConfig()?.anchorName ?? r?.name ?? formatCommerceRoomLabel(props.rooms, props.targetRoomId)
  })
  const targetDuplicateId = createMemo(() => {
    const r = targetRoom()
    if (r?.live === false || props.targetRemoved || !props.targetRoomId) return null
    const name = targetName()
    return (duplicateNames().get(name) ?? 0) > 1 ? props.targetRoomId : null
  })
  const isFollowing = createMemo(() => Boolean(props.followFocus) && !props.targetRemoved)
  const isManuallyLocked = createMemo(() => !isFollowing() && !props.targetRemoved && Boolean(props.targetRoomId))
  const targetTitle = createMemo(() => {
    const roomId = props.targetRoomId ?? ''
    const base = targetDuplicateId() ? `${targetName()} #${targetDuplicateId()}` : `${targetName()}${roomId ? ` #${roomId}` : ''}`
    return `${base} · ${isManuallyLocked() ? '已手动固定（点击换房）' : '跟随焦点（点击换房）'}`
  })
  const canOpenRoomMenu = createMemo(() => props.rooms.length > 0 && !sending() && !isLockedByPendingOrder())
  createEffect(canOpenRoomMenu, allowed => {
    if (!allowed) setRoomMenuOpen(false)
  })

  const hasStage = createMemo(() => Boolean(confirmSnapshot() || receipt()))
  const stagePhase = createMemo(() => receipt() ? 'sending' : 'confirm')
  const receiptStatus = createMemo(() => {
    const cur = receipt()
    if (!cur) return ''
    if (sending()) return 'submitting'
    if (deliveredDuringReview(cur)) return cur.stages.display.state === 'done' ? 'display_ended' : 'displaying'
    return cur.status
  })
  const isPureRingStatus = createMemo(() => {
    const st = receiptStatus()
    return st === 'submitting' || (receipt()?.status !== 'auditing' && (st === 'displaying' || st === 'display_ended') && !receiptActions() && !showDetails())
  })

  const viewAmount = () => receipt()?.amount ?? confirmSnapshot()?.amount ?? activeTier()?.amount
  const duration = () => receipt()?.durationLabel ?? confirmSnapshot()?.tier.durationLabel ?? activeTier()?.durationLabel
  const tierToneClass = createMemo(() =>
    'is-sc-' + resolveScVisualTier(viewAmount(), confirmSnapshot()?.tier.visualTier ?? activeTier()?.visualTier ?? 'base'),
  )
  const capacity = createMemo(() => {
    const limit = activeTier()?.maxLength
    if (!limit) return 0
    return validation().textLength / limit
  })
  const limitTone = () => capacity() > 1 ? 'is-over' : capacity() >= 0.85 ? 'is-near' : ''
  const shortBalance = (tier: SuperChatTierOption) => {
    const balance = activeConfig()?.balanceCny
    return balance != null && tier.amount > balance
  }
  const tabTier = () => activeTier() && !activeTier()?.unavailableReason ? activeTier()
    : displayTiers().find(t => !t.unavailableReason)
  const openOfficial = session.bridge?.openOfficialOrders

  const leftCtaLabel = createMemo(() => {
    const st = receiptStatus()
    if (st === 'uncertain') return '待核对'
    if (st === 'auditing') return '审核中'
    if (st === 'submitting') return '处理中…'
    if (st === 'displaying' || st === 'display_ended') return '已提交'
    if (receipt()) return '查看回执'
    if (confirmSnapshot()) return '收起核对'
    return demo ? '模拟核对' : '核对发送'
  })

  return (
    <section
      ref={el => { rootRef = el }}
      tabindex={-1}
      class={[
        'composer-popover commerce-popover sc-composer-popover sc-panel-v2',
        tierToneClass(),
        entered() ? 'is-entered' : 'is-pre-enter',
        {
          'is-sweeping': sweeping(),
          'is-switch-left': props.enterDirection === 'left',
          'is-switch-right': props.enterDirection === 'right',
          'has-stage': hasStage(),
          'is-short-balance': Boolean(activeTier() && shortBalance(activeTier()!)),
        },
      ]}
      role="region"
      aria-label="发送醒目留言面板"
      data-testid="sc-composer-popover"
      data-step={receipt() ? 'receipt' : confirmSnapshot() ? 'review' : 'compose'}
    >
      <Show when={sweeping()}>
        <span class="sc-liquid-sheen" aria-hidden="true" />
      </Show>
      <span class="sc-prism-glint" aria-hidden="true" />

      {/* Shared 42px Ultra-Matte Header (100% aligned with #173 Gift Panel) */}
      <div class="gp-head">
        <div class="gp-target-wrap" ref={el => { targetWrapRef = el }}>
          <span class="gp-to-mark" aria-hidden="true">
            <svg viewBox="0 0 58 40" fill="none">
              <defs>
                <linearGradient id="scDdToGrad" x1="6" y1="4" x2="54" y2="36" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" style={{ 'stop-color': 'var(--gp-to-start)' }} />
                  <stop offset="52%" style={{ 'stop-color': 'var(--gp-to-mid)' }} />
                  <stop offset="100%" style={{ 'stop-color': 'var(--gp-to-end)' }} />
                </linearGradient>
              </defs>
              <path fill="url(#scDdToGrad)" d="M23.1 4.6C23.5 3.6 24.8 3.6 25.1 4.6L19.1 29.8C18.6 32.0 19.6 33.1 21.1 33.1C22.3 33.1 23.6 32.2 24.9 30.8C25.3 30.4 26.0 30.9 25.6 31.5C23.6 34.1 21.1 35.6 18.6 35.6C15.5 35.6 13.9 33.6 14.7 30.0L20.4 6.2C20.6 5.4 22.8 5.2 23.1 4.6Z" />
              <path fill="url(#scDdToGrad)" d="M7.6 16.5C14.8 14.9 22.8 13.9 30.8 13.3C31.5 13.25 31.6 14.2 30.9 14.35C22.9 15.25 15.1 16.3 8.1 17.75C7.3 17.9 7.0 16.65 7.6 16.5Z" />
              <path fill="url(#scDdToGrad)" fill-rule="evenodd" d="M43.4 13.8C50.2 13.8 53.6 18.6 51.8 25.0C50.0 31.4 44.2 35.4 37.6 35.4C30.8 35.4 27.4 30.6 29.2 24.2C31.0 17.8 36.8 13.8 43.4 13.8ZM43.0 14.9C38.4 14.9 34.4 18.4 33.0 24.2C31.6 30.0 33.8 34.3 38.0 34.3C42.6 34.3 46.6 30.8 48.0 25.0C49.4 19.2 47.2 14.9 43.0 14.9Z" />
            </svg>
          </span>

          <button
            ref={el => { targetBtnRef = el }}
            type="button"
            class={['gp-target-btn', {
              'is-locked': isManuallyLocked(),
              'is-warn': props.targetRemoved || targetRoom()?.live === false,
              'is-arming': Boolean(confirmSnapshot()),
            }]}
            disabled={!canOpenRoomMenu()}
            aria-haspopup="listbox"
            aria-expanded={roomMenuOpen() ? 'true' : 'false'}
            data-testid="commerce-target-trigger"
            title={targetTitle()}
            onClick={() => setRoomMenuOpen(v => !v)}
          >
            <span class="gp-avatar">
              {props.targetRemoved ? '!' : (Array.from(targetName())[0] ?? '·')}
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
            <div class="gp-room-menu" role="listbox" aria-label="选择直播间" data-testid="commerce-target-menu">
              <Show when={props.onToggleFollowFocus}>
                <div
                  class="gp-follow-row"
                  data-testid="sc-follow-focus-row"
                  onClick={() => {
                    setConfirmSnapshot(null)
                    setAutoLockNotice(null)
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
                    data-testid="sc-follow-focus-switch"
                    onClick={e => {
                      e.stopPropagation()
                      setConfirmSnapshot(null)
                      setAutoLockNotice(null)
                      props.onToggleFollowFocus?.(!isFollowing())
                    }}
                  />
                </div>
              </Show>
              <For each={props.rooms}>
                {room => {
                  const isCur = () => room.biliId === props.targetRoomId && !props.targetRemoved
                  const isFocus = () => room.biliId === props.composerRoomId
                  const hasDraft = () => Boolean(drafts()[superChatDraftKey(accountUid(), room.biliId)]?.text?.trim())
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={isCur() ? 'true' : 'false'}
                      disabled={room.live === false}
                      class={['gp-room-option', { 'is-current': isCur() }]}
                      data-testid={`commerce-target-option-${room.biliId}`}
                      title={`${room.name} #${room.biliId}`}
                      onClick={() => {
                        setConfirmSnapshot(null)
                        setRoomMenuOpen(false)
                        setAutoLockNotice(null)
                        targetBtnRef?.focus({ preventScroll: true })
                        if (room.biliId !== props.targetRoomId || props.targetRemoved || isFollowing()) {
                          props.onSelectTarget(room.biliId)
                        }
                      }}
                    >
                      <span class="gp-room-option-left">
                        <span class="gp-avatar">{Array.from(room.name)[0] ?? '·'}</span>
                        <span class="gp-room-name">{room.name}</span>
                        <Show when={isFocus()}>
                          <span class="gp-follow-dot" title="当前焦点" />
                        </Show>
                      </span>
                      <span class="gp-room-option-right">
                        <Show when={hasDraft()}>
                          <span class="sc-draft-pill">草稿</span>
                        </Show>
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
            class={['gp-balance', { 'is-low': Boolean(activeTier() && shortBalance(activeTier()!)) }]}
            title={batteries() !== null ? `${demo ? '模拟余额' : '余额'} ${batteries()!.toLocaleString('zh-CN')} 电池（¥${activeConfig()?.balanceCny}）` : props.account.signedIn ? '余额' : '未登录'}
            data-testid="commerce-balance"
          >
            <svg width="13" height="9" viewBox="0 0 16 10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="1" y="1.5" width="11.5" height="7" rx="2" />
              <line x1="14.5" y1="3.8" x2="14.5" y2="6.2" />
            </svg>
            <strong class="mono">
              {!props.account.signedIn
                ? '未登录'
                : batteries() !== null
                  ? batteries()!.toLocaleString('zh-CN')
                  : '—'}
            </strong>
          </span>

          <button
            type="button"
            class={['gp-icon-btn', { 'is-spinning': loading() }]}
            aria-label="刷新醒目留言档位"
            title="刷新档位"
            disabled={loading() || submitting()}
            onClick={() => { setReviewError(null); refresh() }}
          >
            <RefreshCw size={12.5} strokeWidth={1.75} />
          </button>

          <button
            type="button"
            class="gp-icon-btn"
            aria-label="关闭醒目留言面板"
            title="关闭"
            onClick={() => props.onClose()}
          >
            <X size={12.5} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      {/* Dynamic Two-Column Body: Fixed 416px Left Compose + Seamless 210px Right Stage */}
      <div class="sc-main">
        <div class="sc-compose-col">
          <Show when={journalError()}>
            <div class="sc-inline-err" role="alert">无法读取待核对记录，已阻止提交。</div>
          </Show>
          <Show when={reviewError() ?? loadError()}>
            {err => <div class="sc-inline-err" role="alert">{err()}</div>}
          </Show>
          <Show when={activeConfig()?.warning}>
            {warning => <div class="sc-inline-warn" role="status">{warning()}</div>}
          </Show>

          {/* Airy Floating Text Surface (NO dark sunken pit, NO native blue ring, NO shortcut clutter) */}
          <div class={['sc-float-writer', tierToneClass()]} data-testid="sc-direct-card">
            <textarea
              ref={el => { textareaRef = el }}
              class="sc-textarea"
              aria-label="醒目留言正文"
              aria-invalid={capacity() > 1 ? 'true' : 'false'}
              placeholder={`写下想对 ${targetName()} 说的话…`}
              value={currentDraft().text}
              readonly={!currentDraftKey() || submitting() || isLockedByPendingOrder()}
              data-testid="sc-textarea"
              onInput={e => {
                const val = e.currentTarget.value
                // Auto-lock recipient once user starts typing while follow-focus is enabled
                if (isFollowing() && val.trim().length > 0 && props.targetRoomId) {
                  props.onSelectTarget(props.targetRoomId)
                  setAutoLockNotice(`已自动固定至 ${targetName()}`)
                  clearTimeout(autoLockTimer)
                  autoLockTimer = setTimeout(() => setAutoLockNotice(null), 2600)
                }
                patchDraft({ text: val })
              }}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onKeyDown={handleTextareaKeyDown}
            />

            <div class="sc-writer-foot">
              <div class="sc-writer-meta">
                <Show when={composing()}>
                  <span class="sc-ime-pill">输入法组合中</span>
                </Show>
                <Show when={!composing() && sentNotice()}>
                  {order => (
                    <button
                      type="button"
                      class="sc-whisper-btn"
                      data-testid="sc-sent-whisper"
                      title="查看本次回执"
                      onClick={revisitReceipt}
                    >
                      <Check size={11} aria-hidden="true" />
                      <span>¥{order().amount} {order().status === 'recalled' ? '留言已撤回' : deliveredDuringReview(order()) ? '已公开上屏，审核待定' : '已通过并公开上屏'}</span>
                    </button>
                  )}
                </Show>
                <Show when={!composing() && !sentNotice()}>
                  <Show
                    when={!validation().ok && !loadError() && !loading() && (currentDraft().text.length > 0
                      || !props.account.signedIn || props.targetRemoved || !canSend || activeConfig()?.sendDisabledReason
                      || activeTier()?.unavailableReason || !activeConfig()?.enabled || !activeTier())}
                    fallback={
                      <Show when={autoLockNotice()}>
                        {msg => <span class="sc-meta-quiet" role="status">{msg()}</span>}
                      </Show>
                    }
                  >
                    <span class="sc-meta-err" role="status" data-testid="sc-block-reason">
                      {validation().ok ? '' : (validation() as { ok: false; reason: string }).reason}
                    </span>
                  </Show>
                </Show>
              </div>

              <span class={['mono sc-count', limitTone()]} data-testid="sc-char-count">
                {validation().textLength}/{activeTier()?.maxLength || '—'}
              </span>
            </div>

            <div class="sc-cap-line" aria-hidden="true">
              <div class={['sc-cap-fill', limitTone()]} style={{ transform: `scaleX(${Math.min(capacity(), 1)})` }} />
            </div>
          </div>

          {/* Apple Fluid Liquid Glass Continuous + Magnetic-Snap Lever */}
          <div
            class="sc-lever-stage"
            role="radiogroup"
            aria-label="醒目留言金额档位"
            data-testid="sc-tier-rail"
            onKeyDown={navigateTiers}
          >
            <Show when={!loading() && activeConfig() && !displayTiers().length}>
              <span class="sc-tier-empty">暂无可选档位</span>
            </Show>
            <Show when={displayTiers().length > 0}>
              <div
                ref={el => { trackRef = el }}
                class={['sc-lever-track', { 'is-dragging': dragging(), 'is-disabled': loading() || isLockedByPendingOrder() || submitting() }]}
                role="slider"
                tabindex={loading() || isLockedByPendingOrder() || submitting() ? -1 : 0}
                aria-label="拖动或点击选择醒目留言档位"
                aria-valuemin={0}
                aria-valuemax={Math.max(0, displayTiers().length - 1)}
                aria-valuenow={tierIndex()}
                aria-valuetext={activeTier() ? `¥${activeTier()!.amount}` : '请选择档位'}
                onPointerDown={onLeverPointerDown}
                onPointerMove={onLeverPointerMove}
                onPointerUp={onLeverPointerRelease}
                onPointerCancel={onLeverPointerRelease}
                onLostPointerCapture={onLeverPointerRelease}
              >
                <div class="sc-lever-rail" ref={el => { railRef = el }}>
                  <div class="sc-lever-fill" ref={el => { fillRef = el }} />
                </div>
                <For each={displayTiers()}>
                  {(tier, idx) => {
                    const pos = () => stopRatio(idx(), displayTiers().length)
                    const isNear = () => dragging() && Math.abs(leverPos() - pos()) < 0.045
                    return (
                      <span
                        class={['sc-lever-dot', {
                          'is-active': selectedTier(tier) && !dragging(),
                          'is-near': isNear(),
                          'is-disabled': Boolean(tier.unavailableReason),
                        }]}
                        style={{ left: `${(pos() * 100).toFixed(4)}%` }}
                        aria-hidden="true"
                      />
                    )
                  }}
                </For>
                <div class="sc-lever-thumb" ref={el => { thumbRef = el }} aria-hidden="true" />
              </div>

              <div class="sc-lever-stops" style={{ '--tier-count': String(displayTiers().length) }}>
                <For each={displayTiers()}>
                  {tier => {
                    const selected = () => selectedTier(tier)
                    return (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selected() ? 'true' : 'false'}
                        tabindex={tabTier()?.id === tier.id ? 0 : -1}
                        disabled={loading() || Boolean(tier.unavailableReason) || Boolean(receipt()) || submitting()}
                        class={['sc-lever-stop mono', `is-sc-${tier.visualTier}`, {
                          'is-active': selected(),
                          'is-short': shortBalance(tier),
                        }]}
                        title={tier.unavailableReason ?? `¥${tier.amount}（${formatBatteries(tier.amount)} 电池）· ${tier.durationLabel} · 最多 ${tier.maxLength} 字`}
                        data-testid={`sc-tier-${tier.amount}`}
                        onClick={() => selectTier(tier)}
                      >
                        <span>{formatScTierStop(tier)}</span>
                        <span class="sr-only">{tier.unavailableReason ? '不可用' : tier.durationLabel}</span>
                      </button>
                    )
                  }}
                </For>
              </div>
            </Show>
          </div>

          {/* Left Footer Readout + Expand Confirm CTA */}
          <div class="sc-footer-row">
            <div class="sc-readout mono">
              <span class="sc-price-num" data-testid="sc-preview-amount">
                {viewAmount() ? `¥${viewAmount()!.toLocaleString('zh-CN')}` : '—'}
              </span>
              <span class="sc-perk-text" data-testid="sc-duration-hint">
                <Show when={duration() && viewAmount()} fallback={loading() ? '读取档位…' : ''}>
                  {duration()} · {formatBatteries(viewAmount()!)} 电池
                </Show>
              </span>
            </div>

            <button
              type="button"
              class={['sc-cta', { 'is-ghost': Boolean(confirmSnapshot()) || isLockedByPendingOrder() || submitting() }]}
              disabled={composing() || submitting() || loading() || Boolean(receipt()) || (!validation().ok && !confirmSnapshot())}
              data-testid="sc-arm-btn"
              onClick={() => armConfirmation()}
            >
              <span>{leftCtaLabel()}</span>
              <Show when={!confirmSnapshot() && !isLockedByPendingOrder() && !submitting()}>
                <svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M5 12h14" /><path d="m13 6 6 6-6 6" />
                </svg>
              </Show>
            </button>
          </div>
        </div>

        {/* Seamless Right Stage (210px): Upstream-Only Confirm -> Pure Apple Pay Ring */}
        <aside
          class="sc-stage"
          data-phase={stagePhase()}
          data-status={receiptStatus()}
          aria-label="醒目留言核对与状态"
          data-testid="sc-stage"
        >
          {/* Confirm View (Upstream Fields Only: Price, Batteries+Duration, Balance Delta, Payer, Pay CTA) */}
          <div
            ref={el => { confirmBarRef = el }}
            tabindex={confirmSnapshot() ? -1 : undefined}
            class="sc-stage-confirm"
            data-testid={confirmSnapshot() ? 'sc-confirm-bar' : undefined}
          >
            <Show when={confirmSnapshot()}>
              {snap => {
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
                  <>
                    <div class="sc-stage-hero sc-stagger sc-stagger-1 mono">
                      <Show when={demo}>
                        <span class="sc-demo-chip" data-testid="commerce-preview-note">模拟 · 不扣费</span>
                      </Show>
                      <strong class="sc-stage-price">¥{snap().amount.toLocaleString('zh-CN')}</strong>
                      <span class="sc-stage-sub">
                        <svg width="13" height="9" viewBox="0 0 16 10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <rect x="1" y="1.5" width="11.5" height="7" rx="2" />
                          <line x1="14.5" y1="3.8" x2="14.5" y2="6.2" />
                        </svg>
                        <span>{formatBatteries(snap().amount)} · {formatScDurationFull(snap().tier.durationLabel)}</span>
                      </span>
                    </div>

                    <Show
                      when={!staleConfirmReason()}
                      fallback={
                        <div class="sc-stage-stale sc-stagger sc-stagger-2" role="alert" data-testid="sc-confirm-stale">
                          <AlertTriangle size={12.5} aria-hidden="true" />
                          <span>{staleConfirmReason()}</span>
                        </div>
                      }
                    >
                      <Show when={curBalBat() != null}>
                        <div class="sc-stage-wallet sc-stagger sc-stagger-2 mono">
                          <div class="sc-stage-bar">
                            <span class="sc-stage-bar-spend" style={{ width: `${spendPct()}%` }} />
                            <span class="sc-stage-bar-remain" />
                          </div>
                          <div class="sc-stage-bal-row">
                            <span>{curBalBat()!.toLocaleString('zh-CN')}</span>
                            <span>→ <strong>{afterBat()!.toLocaleString('zh-CN')}</strong></span>
                          </div>
                        </div>
                      </Show>
                    </Show>

                    <div class="sc-stage-bottom sc-stagger sc-stagger-3">
                      <div class="sc-stage-payer" title={`${props.account.name} · UID ${props.account.uid}`}>
                        <span class="sc-payer-avatar" aria-hidden="true">
                          <Show when={props.account.avatar} fallback={Array.from(props.account.name)[0] ?? '·'}>
                            {src => <img src={src()} alt="" referrerpolicy="no-referrer" />}
                          </Show>
                        </span>
                        <bdi>{props.account.name}</bdi>
                      </div>
                      <button
                        type="button"
                        class="sc-cta sc-stage-pay-btn"
                        disabled={dragging() || submitting() || !confirmReady() || Boolean(staleConfirmReason())}
                        data-testid="sc-commit-btn"
                        onClick={event => { if (event.isTrusted && event.detail <= 1) void commitSuperChat(snap()) }}
                      >
                        {!confirmReady()
                          ? '核验中…'
                          : demo ? `模拟提交 · ¥${snap().amount}` : `确认支付 · ¥${snap().amount}`}
                      </button>
                    </div>
                  </>
                )
              }}
            </Show>
          </div>

          {/* Pure Apple Pay Ring / Checkmark / On-Demand Error View */}
          <div
            class={['sc-stage-pay', { 'has-actions': Boolean(receipt() && !isPureRingStatus()) }]}
            role="status"
            data-testid={receipt() ? 'sc-lifecycle-box' : undefined}
            data-sc-status={receiptStatus() || undefined}
          >
            <div class="sc-apple-ring-wrap" ref={el => { orbitalOriginRef = el }}>
              <svg class="sc-ring-svg" viewBox="0 0 68 68" aria-hidden="true">
                <circle class="sc-ar-track" cx="34" cy="34" r="28" />
                <circle class="sc-ar-arc" cx="34" cy="34" r="28" transform="rotate(-90 34 34)" />
                <path class="sc-ar-check" d="M21.5 34.5 L30.2 43.2 L47 25.5" />
                <g class="sc-ar-warn">
                  <line x1="34" y1="22.5" x2="34" y2="37.5" />
                  <circle cx="34" cy="44.5" r="1.5" fill="currentColor" stroke="none" />
                </g>
                <g class="sc-ar-err">
                  <line x1="25.5" y1="25.5" x2="42.5" y2="42.5" />
                  <line x1="42.5" y1="25.5" x2="25.5" y2="42.5" />
                </g>
              </svg>
            </div>

            <Show when={!isPureRingStatus() ? receipt() : null}>
              {cur => {
                const st = () => receiptStatus()
                const orderLabel = () => demo ? `模拟单号 ${cur().orderId}` : orderReference(cur())
                const title = () => demo
                  ? (cur().status === 'displaying' ? '模拟已上屏' : '模拟审核中')
                  : deliveredDuringReview(cur()) ? '留言已展示' : superChatReceiptTitle(cur())
                const sub = () => {
                  if (demo) return '未真实发送或扣费'
                  if (deliveredDuringReview(cur())) return `已付 ¥${cur().amount} · 审核待定`
                  if (st() === 'uncertain') return '已锁单防重发'
                  if (st() === 'auditing') return `已实付 ¥${cur().amount}`
                  if (st() === 'rejected' || st() === 'recalled') return '以官方账单为准'
                  return `${cur().roomName} · ${cur().durationLabel}`
                }
                const tone = () => st() === 'rejected' ? 'is-error'
                  : (st() === 'uncertain' || st() === 'recalled' || st() === 'revise_required') ? 'is-warn' : ''
                return (
                  <div class={['sc-pay-extra', tone()]}>
                    <div class="sc-pay-extra-head">
                      <div class="sc-pay-extra-title">{title()}</div>
                      <div class="sc-pay-extra-sub">{sub()}</div>
                    </div>

                    <button
                      type="button"
                      class="sc-pay-order-pill mono"
                      aria-expanded={showDetails() ? 'true' : 'false'}
                      aria-label={orderLabel()}
                      title={orderLabel()}
                      onClick={() => setShowDetails(prev => !prev)}
                    >
                      #{cur().orderId}
                    </button>

                    <Show when={showDetails()}>
                      <div class="sc-pay-detail-card">
                        <span class="mono">{orderLabel()}</span>
                        <p>{cur().message}</p>
                        <Show when={cur().text}>
                          <blockquote class="sc-pay-quote">{cur().text}</blockquote>
                        </Show>
                      </div>
                    </Show>

                    <div class="sc-pay-actions">
                      <Show when={isLockedByPendingOrder() || (!demo && ['displaying', 'display_ended'].includes(st()))}>
                        <Show when={canQuery}>
                          <button
                            type="button"
                            class="sc-mini-btn is-primary"
                            disabled={submitting()}
                            data-testid="sc-query-order-btn"
                            onClick={() => void refreshPendingOrder()}
                          >
                            {submitting() ? '核验中…' : demo ? '模拟核验' : '查状态'}
                          </button>
                        </Show>
                      </Show>

                      <Show when={['rejected', 'recalled', 'revise_required', 'displaying', 'display_ended'].includes(st())}>
                        <button
                          type="button"
                          class="sc-mini-btn is-primary"
                          disabled={submitting()}
                          data-testid="sc-receipt-dismiss"
                          onClick={() => {
                            setShowDetails(false)
                            setReceipt(null)
                            queueMicrotask(() => textareaRef?.focus({ preventScroll: true }))
                          }}
                        >
                          {cur().status === 'rejected' || cur().status === 'recalled' ? '重编' : '完成'}
                        </button>
                      </Show>

                      <Show when={!demo && !sending()}>
                        <Show
                          when={openOfficial}
                          fallback={
                            <a
                              class="sc-mini-btn"
                              href={cur().officialCheckUrl ?? BILI_OFFICIAL_ORDER_URL}
                              target="_blank"
                              rel="noopener noreferrer"
                              data-testid="sc-official-link"
                            >
                              账单 <ExternalLink size={10} aria-hidden="true" />
                            </a>
                          }
                        >
                          {open => (
                            <button
                              type="button"
                              class="sc-mini-btn"
                              data-testid="sc-official-link"
                              onClick={() => void open()().catch(() => setLoadError('无法打开官方账单说明。'))}
                            >
                              账单 <ExternalLink size={10} aria-hidden="true" />
                            </button>
                          )}
                        </Show>
                      </Show>
                    </div>
                  </div>
                )
              }}
            </Show>
          </div>
        </aside>
      </div>
    </section>
  )
}
