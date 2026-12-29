import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { AlertTriangle, Loader2, RefreshCw, User, X } from './icons.tsx'
import type {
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
  validateSuperChatDraft,
  type SuperChatConfirmationSnapshot,
  type SuperChatDraftEntry,
} from './commerce-client.ts'
import { superChatOrders } from './commerce-orders.ts'
import { CommerceConfirmationTarget, CommerceOrderLink, CommerceTargetRail, orderReference, restoreCommerceFocus } from './CommerceTargetRail.tsx'
import { useCommerceContext, useConfirmationGuard, type CommercePanelProps, type ConfirmationIdentity } from './use-commerce-context.ts'

export function SuperChatComposerPopover(props: CommercePanelProps) {
  const session = openCommerceSession()
  const demo = session.mode === 'demo'
  const [journalError, setJournalError] = createSignal(false)
  const canQuery = demo || typeof session.bridge?.querySuperChatOrder === 'function'
  const canSend = demo || typeof session.bridge?.sendSuperChat === 'function'

  const [drafts, setDrafts] = createSignal<Record<string, SuperChatDraftEntry>>(loadSuperChatDrafts(session.mode))
  const [confirmSnapshot, setConfirmSnapshot] = createSignal<(SuperChatConfirmationSnapshot & ConfirmationIdentity) | null>(null)
  const [pendingRequestId, setPendingRequestId] = createSignal<string | null>(null)
  const [submitting, setSubmitting] = createSignal(false)
  const [receipt, setReceipt] = createSignal<SuperChatOrderReceipt | null>(null)

  let textareaRef: HTMLTextAreaElement | undefined

  const { uid: accountUid, roomPresent, loading, loadError, setLoadError, refresh, data: activeConfig } = useCommerceContext(
    props, session, fetchSuperChatConfig,
    () => {
      setConfirmSnapshot(null)
      setPendingRequestId(null)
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
    setPendingRequestId(null)
    patchDraftForKey(currentDraftKey(), patch)
  }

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
      return superChatOrders.watch(session.mode, uid, roomId, (next, busy) => {
        setSubmitting(busy)
        setReceipt(next)
        setJournalError(busy && !next)
        if (!next || busy) return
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
    if (!cfg || cfg.balanceCny === null) return loading() ? '读取余额…' : '余额未知'
    return `${demo ? '模拟余额' : '余额'} ¥${cfg.balanceCny}`
  })

  const isLockedByPendingOrder = createMemo(() => {
    const cur = receipt()
    return Boolean(cur && (cur.status === 'auditing' || cur.status === 'uncertain'))
  })

  function armConfirmation() {
    if (submitting() || loading() || receipt() || confirmSnapshot()) return
    const tier = activeTier()
    if (!tier || !props.targetRoomId || !validation().ok || isLockedByPendingOrder()) return
    setPendingRequestId(createClientRequestId('sc'))
    const quote = activeConfig()
    if (!quote) return
    setConfirmSnapshot({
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

  async function commitSuperChat() {
    if (submitting()) return
    const snap = confirmSnapshot()
    const tier = activeTier()
    if (!snap || !tier || !props.targetRoomId) return
    if (receipt() || staleConfirmReason() || !validation().ok) return
    if (!isCommerceSessionCurrent(session)) {
      setConfirmSnapshot(null)
      setLoadError(demo ? '消费预览连接已变化，请重新打开面板。' : '消费连接已变化，请重新打开面板。')
      return
    }
    const requestId = pendingRequestId()
    if (!requestId) return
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
      message: demo ? '模拟结果待核对，未真实发送或扣费。' : '弱网或代理切换导致未能确认最终状态。为防重复扣费，已禁止重新提交，请先核对回执或打开官方核对入口。',
      stages: buildSuperChatStages('uncertain', amountLabel),
      officialCheckUrl: demo ? undefined : BILI_OFFICIAL_ORDER_URL,
      updatedAt: Date.now(),
    }
    setConfirmSnapshot(null)
    setPendingRequestId(null)
    try {
      await superChatOrders.run(session.mode, 'submit', uncertain, () => submitSuperChatOrder({
        clientRequestId: requestId,
        roomId: snap.roomId,
        accountUid: snap.accountUid,
        tierId: snap.tierId,
        amount: snap.amount,
        text: snap.text,
        quoteVersion: snap.quoteVersion,
      }, { roomName, tier }, session))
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

  function handleTextareaKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.repeat || event.keyCode === 229) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      armConfirmation()
    }
  }

  const tierToneClass = createMemo(() => `is-sc-${activeTier()?.visualTier ?? 'base'}`)

  return (
    <section
      class="composer-popover commerce-popover sc-composer-popover"
      role="region"
      aria-label="发送醒目留言面板"
      data-testid="sc-composer-popover"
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
          anchorName={activeConfig()?.anchorName}
          mode={session.mode}
          onSelectTarget={biliId => {
            setConfirmSnapshot(null)
            props.onSelectTarget(biliId)
          }}
        />
        <div class="sc-top-actions">
          <button
            type="button"
            class="icon-button commerce-mini-icon"
            aria-label="刷新醒目留言档位"
            title="刷新档位"
            onClick={refresh}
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
      </div>

      <Show when={journalError()}>
        <div class="commerce-inline-banner is-error" role="alert">
          无法读取待核对记录，已阻止提交。
          <CommerceOrderLink openOfficialOrders={session.bridge?.openOfficialOrders} onError={setLoadError} />
        </div>
      </Show>
      <Show when={activeConfig()?.warning}>
        {warning => <div class="commerce-inline-banner" role="status">{warning()}</div>}
      </Show>
      <Show when={loadError()}>
        {err => <div class="commerce-inline-banner is-error" role="alert">{err()}</div>}
      </Show>

      {/* SC-A: Direct-In-Card WYSIWYG Glass SuperChat */}
      <div class={['sc-direct-card', tierToneClass()]} data-testid="sc-direct-card">
        <div class="sc-direct-head">
          <div class="sc-direct-author">
            <span class="sc-direct-avatar">
              <Show
                when={props.account.avatar}
                fallback={<User size={11} strokeWidth={1.9} aria-hidden="true" />}
              >
                {src => <img src={src()} alt="" referrerpolicy="no-referrer" />}
              </Show>
            </span>
            <span class="sc-direct-name" title={props.account.name}>{props.account.name}</span>
            <span class="sc-direct-hint">{demo ? '本地预览 · 不会发到直播间' : '预览 · 实际以平台审核为准'}</span>
          </div>
          <span class="sc-direct-price mono" data-testid="sc-preview-amount">
            {isLockedByPendingOrder() ? `${receipt()!.currencySymbol}${receipt()!.amount}`
              : activeTier() ? `${activeTier()!.currencySymbol}${activeTier()!.amount}` : '—'}
          </span>
        </div>

        <textarea
          ref={el => { textareaRef = el }}
          class="sc-direct-textarea"
          aria-label="醒目留言正文"
          placeholder="直接在此撰写醒目留言（Enter 换行，⌘/Ctrl+Enter 核对发送）…"
          value={isLockedByPendingOrder() ? receipt()!.text : currentDraft().text}
          readonly={!currentDraftKey() || isLockedByPendingOrder() || submitting()}
          data-testid="sc-textarea"
          onInput={e => {
            patchDraft({ text: e.currentTarget.value })
          }}
          onKeyDown={handleTextareaKeyDown}
        />

        <div class="sc-direct-foot">
          <span data-testid="sc-duration-hint">
            {isLockedByPendingOrder() ? `原单预计展示 ${receipt()!.durationLabel}` : activeTier()
              ? `预计展示 ${activeTier()!.durationLabel}（按当前房间档位）`
              : loading()
                ? '读取房间档位…'
                : '暂无可用档位'}
          </span>
          <span
            class={['mono', { 'is-over': Boolean(activeTier() && validation().textLength > activeTier()!.maxLength) }]}
            data-testid="sc-char-count"
          >
            {isLockedByPendingOrder() ? `${receipt()!.text.length} 字` : `${validation().textLength}/${activeTier()?.maxLength || '—'}`}
          </span>
        </div>
      </div>

      {/* Authoritative Tier Rail */}
      <div class="sc-tier-rail" role="radiogroup" aria-label="醒目留言金额档位" data-testid="sc-tier-rail">
        <Show
          when={(activeConfig()?.tiers.length ?? 0) > 0}
          fallback={(
            <div class="gift-shelf-empty" role="status">
              <Show when={loading()}><Loader2 size={13} class="is-spinning" aria-hidden="true" /></Show>
              <span>{loading() ? '读取当前房间可用档位…' : loadError() ? '无法读取档位' : activeConfig()?.disabledReason ?? '当前房间暂无可用档位'}</span>
            </div>
          )}
        >
          <For each={activeConfig()?.tiers ?? []}>
            {tier => {
              const selected = () => activeTier()?.id === tier.id
              return (
                <button
                  type="button"
                  role="radio"
                  aria-checked={selected() ? 'true' : 'false'}
                  disabled={Boolean(tier.unavailableReason) || isLockedByPendingOrder()}
                  class={[
                    'sc-tier-opt',
                    `is-sc-${tier.visualTier}`,
                    { 'is-active': selected(), 'is-disabled': Boolean(tier.unavailableReason) },
                  ]}
                  title={tier.unavailableReason ?? `${tier.currencySymbol}${tier.amount} · 预计 ${tier.durationLabel} · 最多 ${tier.maxLength} 字`}
                  data-testid={`sc-tier-${tier.amount}`}
                  onClick={() => {
                    patchDraft({ tierId: tier.id })
                  }}
                >
                  <span class="sc-tier-amt mono">{tier.currencySymbol}{tier.amount}</span>
                  <span class="sc-tier-dur">{tier.unavailableReason ? '不可用' : tier.durationLabel}</span>
                </button>
              )
            }}
          </For>
        </Show>
      </div>

      {/* Lifecycle Tracker / Confirmation Gate / Submit Footer */}
      <Show
        when={receipt()}
        fallback={(
          <Show
            when={confirmSnapshot()}
            fallback={(
              <div class="sc-footer-row">
                <div class="sc-footer-note">
                  <Show
                    when={!validation().ok && (currentDraft().text.length > 0 || !props.account.signedIn || props.targetRemoved
                      || !canSend || activeConfig()?.sendDisabledReason || activeTier()?.unavailableReason || !(activeConfig()?.enabled ?? true))}
                    fallback={(
                      <span class="sc-draft-isolation-note" data-testid="sc-draft-isolation">
                        草稿按 {props.account.name} × {props.targetRoomId ?? '--'} 独立保存
                      </span>
                    )}
                  >
                    <span class="gift-disclosure-error" role="status" data-testid="sc-block-reason">
                      {validation().ok ? '' : (validation() as { ok: false; reason: string }).reason}
                    </span>
                  </Show>
                </div>
                <button
                  type="button"
                  class="add-button commerce-primary-btn"
                  disabled={submitting() || loading() || !validation().ok || isLockedByPendingOrder()}
                  data-testid="sc-arm-btn"
                  onClick={armConfirmation}
                >
                  {demo ? '核对模拟发送' : '核对发送'} {activeTier() ? `${activeTier()!.currencySymbol}${activeTier()!.amount}` : ''}
                </button>
              </div>
            )}
          >
            {snap => (
              <div
                ref={restoreCommerceFocus}
                tabindex={-1}
                class={['commerce-confirm-bar', { 'is-stale': Boolean(staleConfirmReason()) }]}
                role="region"
                aria-label="发送醒目留言前核对"
                data-testid="sc-confirm-bar"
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
                          quote={activeConfig()}
                          balance={balanceText()}
                          demo={demo}
                        />
                        <span>
                          {demo ? '档位' : '实际消耗'} <strong class="mono">{activeTier()?.currencySymbol}{snap().amount}</strong> · 预计 {activeTier()?.durationLabel} · 正文 <strong class="mono">{validation().textLength}</strong> 字（切焦不改投）
                        </span>
                      </>
                    )}
                  >
                    {reason => (
                      <span class="commerce-stale-msg" role="alert" data-testid="sc-confirm-stale">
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
                      restoreCommerceFocus(textareaRef)
                    }}
                  >
                    返回修改
                  </button>
                  <button
                    type="button"
                    class="add-button commerce-commit-btn"
                    disabled={submitting() || Boolean(staleConfirmReason())}
                    data-testid="sc-commit-btn"
                    onClick={() => void commitSuperChat()}
                  >
                    {submitting() ? '提交中…' : `${demo ? '模拟提交' : '确认提交'} ${activeTier()?.currencySymbol ?? '¥'}${snap().amount}`}
                  </button>
                </div>
              </div>
            )}
          </Show>
        )}
      >
        {cur => (
          <div class="sc-lifecycle-box" role="status" data-testid="sc-lifecycle-box" data-sc-status={cur().status}>
            <Show when={demo}><strong>本地模拟回执 · 未真实发送或扣费</strong></Show>
            <div class="sc-stages-grid" aria-label="醒目留言四段状态">
              <div class={`sc-stage-node is-${cur().stages.submit.state}`} data-testid="sc-stage-submit">
                <span>1. 提交</span>
                <strong>{submitting() ? '等待回执' : cur().stages.submit.label}</strong>
              </div>
              <div class={`sc-stage-node is-${cur().stages.charge.state}`} data-testid="sc-stage-charge">
                <span>2. {demo ? '模拟消耗' : '扣费'}</span>
                <strong>{cur().stages.charge.label}</strong>
              </div>
              <div class={`sc-stage-node is-${cur().stages.audit.state}`} data-testid="sc-stage-audit">
                <span>3. 审核</span>
                <strong>{cur().stages.audit.label}</strong>
              </div>
              <div class={`sc-stage-node is-${cur().stages.display.state}`} data-testid="sc-stage-display">
                <span>4. 展示</span>
                <strong>{cur().stages.display.label}</strong>
              </div>
            </div>

            <div class={['sc-lifecycle-msg', {
              'is-warn': cur().status === 'auditing' || cur().status === 'revise_required' || cur().status === 'recalled',
              'is-error': cur().status === 'rejected' || cur().status === 'uncertain',
              'is-ok': cur().status === 'displaying' || cur().status === 'display_ended',
            }]}>
              <span class="mono">[{demo ? cur().orderId : orderReference(cur())}]</span> {submitting() ? '等待原单回执，请勿重复提交。' : cur().message}
            </div>

            <div class="commerce-receipt-actions">
              <Show when={isLockedByPendingOrder() || (!demo && ['displaying', 'display_ended', 'recalled'].includes(cur().status))}>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={submitting() || !canQuery}
                  title={canQuery ? undefined : '当前连接不支持核对回执，请前往官方核对。'}
                  data-testid="sc-query-order-btn"
                  onClick={() => void refreshPendingOrder()}
                >
                  {!canQuery ? '暂不能核验' : submitting() ? '核验中…' : demo ? '模拟核验' : '核对回执'}
                </button>
              </Show>
              <Show when={!demo}>
                <CommerceOrderLink openOfficialOrders={session.bridge?.openOfficialOrders} onError={setLoadError} />
              </Show>
              <Show when={cur().status === 'revise_required'}>
                <button
                  type="button"
                  class="add-button commerce-primary-btn"
                  data-testid="sc-revise-btn"
                  onClick={() => {
                    setReceipt(null)
                    queueMicrotask(() => textareaRef?.focus())
                  }}
                >
                  回到卡片改稿
                </button>
              </Show>
              <Show when={cur().status === 'rejected' || cur().status === 'displaying' || cur().status === 'display_ended' || cur().status === 'recalled'}>
                <button
                  type="button"
                  class="add-button commerce-primary-btn"
                  disabled={submitting()}
                  data-testid="sc-receipt-dismiss"
                  onClick={() => setReceipt(null)}
                >
                  {cur().status === 'rejected' ? '重新编辑' : '完成'}
                </button>
              </Show>
            </div>
          </div>
        )}
      </Show>
    </section>
  )
}
