import { UidAvatar } from './UidAvatar.tsx'
import type { LoadUidDetails } from './uid-profile.ts'
import { historyRoomName, type FollowedRooms } from './history-room.ts'
import { useUidLookup } from './use-uid-lookup.ts'
import type { UidBank } from './use-uid-bank.ts'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { copyText } from './clipboard.ts'
import { highlightLimitNotice, maxHighlightUids, setupForRoom, type DanmakuSetup, type RoomLabel } from './danmaku-setup.ts'
import { DanmakuEventBody } from './DanmakuEventBody.tsx'
import {
  ddEventKindLabels,
  formatRmb,
  type DDEvent,
} from './dd-events.ts'
import { Check, Copy, ExternalLink, RefreshCw, Search, Star, User, X } from './icons.tsx'
import { normalizeBiliUid } from './live-danmaku.ts'
import { eventAmountLabel } from './studio-inspector-model.ts'

const clockFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

export function UidFootprintPanel(props: {
  bank: UidBank
  uid?: string
  roomMap: ReadonlyMap<string, RoomLabel>
  followedRooms?: FollowedRooms
  setup: DanmakuSetup
  loadFootprint: LoadUidDetails
  onSelectUid: (uid: string) => void
  onToggleHighlightUid: (uid: string) => void
  onJumpContext?: (event: DDEvent) => void
  onFocusRoom?: (biliRoomId: string) => void
  onClose?: () => void
  compact?: boolean
}) {
  const [draftUid, setDraftUid] = createSignal('')
  const [invalid, setInvalid] = createSignal(false)
  const [copiedKey, setCopiedKey] = createSignal('')
  const activeUid = createMemo(() => normalizeBiliUid(props.uid))
  const isWatched = createMemo(() => {
    const uid = activeUid()
    return Boolean(uid && props.setup.highlightUids.includes(uid))
  })
  const full = () => !isWatched() && props.setup.highlightUids.length >= maxHighlightUids

  const lookup = useUidLookup(props.bank, activeUid, props.loadFootprint)
  const { footprint, loading } = lookup
  const profile = createMemo(() => props.bank.displayProfile(activeUid() ?? '', lookup.details()))
  const error = () => invalid() ? '请输入有效的纯数字 B 站 UID。'
    : activeUid() && !props.bank.owner() ? '会话暂不可用，请检查登录状态和连接。'
    : lookup.failed() ? '读取该 UID 跨房记录失败，请稍后重试。' : ''

  createEffect(lookup.request, ({ uid }) => {
    setInvalid(false)
    setCopiedKey('')
    setDraftUid(uid ?? '')
  })

  async function handleCopy(key: string, text: string) {
    const current = lookup.request()
    if (await copyText(text) && current === lookup.request()) {
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(prev => (prev === key ? '' : prev)), 1500)
    }
  }

  function submitLookup(event: SubmitEvent) {
    event.preventDefault()
    const raw = draftUid().trim().replace(/^uid[:：]/i, '')
    const parsed = normalizeBiliUid(raw)
    if (!parsed) {
      setInvalid(true)
      return
    }
    setInvalid(false)
    if (parsed === activeUid()) lookup.refresh()
    else props.onSelectUid(parsed)
  }

  return (
    <section
      class={['uid-footprint-panel', { 'is-compact': props.compact }]}
      aria-label="B站 UID 跨房轨迹画像"
      data-testid="uid-footprint-panel"
    >
      <div class="uid-panel-head">
        <div class="uid-panel-title">
          <User size={13} aria-hidden="true" />
          <strong>UID 跨房轨迹画像</strong>
        </div>
        <div class="uid-panel-head-actions">
          <Show when={activeUid()}>
            <button
              type="button"
              class="icon-button"
              title="刷新该 UID 最新轨迹"
              aria-label="刷新该 UID 最新轨迹"
              disabled={loading() || !props.bank.owner()}
              onClick={() => lookup.refresh()}
            >
              <RefreshCw size={12} class={loading() ? 'feedback-spin' : undefined} aria-hidden="true" />
            </button>
          </Show>
          <Show when={props.onClose}>
            {close => (
              <button
                type="button"
                class="icon-button"
                aria-label="关闭 UID 轨迹画像"
                onClick={() => close()()}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </Show>
        </div>
      </div>

      <form class="uid-lookup-form" onSubmit={submitLookup}>
        <label class="uid-lookup-input">
          <Search size={12} aria-hidden="true" />
          <input
            value={draftUid()}
            placeholder="输入 B 站 UID 反查全场跨房发言与打赏…"
            aria-label="输入 B 站 UID 查询"
            data-testid="uid-lookup-input"
            onInput={event => setDraftUid(event.currentTarget.value)}
          />
        </label>
        <button type="submit" class="quiet-button compact-btn">查询</button>
      </form>

      <Show when={error()}>
        {msg => <p class="uid-panel-status is-error" role="alert">{msg()}</p>}
      </Show>

      <Show
        when={activeUid()}
        fallback={(
          <div class="uid-empty-state">
            <p>点击任意事件发送者，或在上方输入 B 站 UID，即可汇总此人在所有直播间的出没、弹幕与打赏轨迹。</p>
            <Show when={props.setup.highlightUids.length > 0}>
              <div class="uid-watched-quick">
                <span>已盯防 UID：</span>
                <div class="uid-watched-chips">
                  <For each={props.setup.highlightUids}>
                    {watchedUid => {
                      const person = createMemo(() => props.bank.displayProfile(watchedUid))
                      return (
                        <button
                          type="button"
                          class="uid-chip-btn is-watched"
                          onClick={() => props.onSelectUid(watchedUid)}
                        >
                          <Star size={10} filled aria-hidden="true" />
                          <UidAvatar src={person().avatar} />
                          <span>{person().name ? `${person().name} · ${watchedUid}` : watchedUid}</span>
                        </button>
                      )
                    }}
                  </For>
                </div>
              </div>
            </Show>
          </div>
        )}
      >
        {uid => (
          <div class="uid-profile-body">
            <div class="uid-identity-card">
              <div class="uid-identity-top">
                <div class="uid-identity-names">
                  <UidAvatar src={profile().avatar} />
                  <strong class="uid-primary-name">
                    {profile().name ?? `UID ${uid()}`}
                  </strong>
                  <code class="uid-code-badge" data-testid="uid-profile-uid">UID {uid()}</code>
                </div>
                <div class="uid-identity-actions">
                  <button
                    type="button"
                    class={['danmaku-inline-btn', { 'is-copied': copiedKey() === `uid:${uid()}` }]}
                    aria-label={`复制 UID ${uid()}`}
                    onClick={() => void handleCopy(`uid:${uid()}`, uid())}
                  >
                    <Show when={copiedKey() === `uid:${uid()}`} fallback={<Copy size={11} aria-hidden="true" />}>
                      <Check size={11} aria-hidden="true" />
                    </Show>
                    <span>{copiedKey() === `uid:${uid()}` ? '已复制' : '复制 UID'}</span>
                  </button>
                  <button
                    type="button"
                    class={['danmaku-inline-btn uid-watch-btn', { 'is-active': isWatched() }]}
                    aria-pressed={isWatched() ? 'true' : 'false'}
                    data-testid="uid-toggle-watch-btn"
                    disabled={full() || !props.bank.owner()}
                    title={full() ? highlightLimitNotice : undefined}
                    onClick={() => props.onToggleHighlightUid(uid())}
                  >
                    <Star size={11} filled={isWatched()} aria-hidden="true" />
                    <span>{isWatched() ? '已盯防高亮' : full() ? '名单已满' : '设为盯防'}</span>
                  </button>
                  <a
                    class="danmaku-inline-btn"
                    href={`https://space.bilibili.com/${uid()}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <ExternalLink size={11} aria-hidden="true" />主页
                  </a>
                </div>
              </div>

              <Show when={footprint()}>
                {fp => (
                  <>
                    <Show when={fp().names.length > 1}>
                      <div class="uid-aka-line">
                        曾用名：{fp().names.slice(1).join(' / ')}
                      </div>
                    </Show>
                    <div class="uid-kpi-grid" data-testid="uid-kpi-grid">
                      <div class="uid-kpi">
                        <span>出没直播间</span>
                        <strong>{fp().rooms.length}</strong>
                      </div>
                      <div class="uid-kpi">
                        <span>累计打赏</span>
                        <strong class={fp().totalAmountRmb > 0 ? 'is-paid' : undefined}>
                          {formatRmb(fp().totalAmountRmb)}
                        </strong>
                      </div>
                      <div class="uid-kpi">
                        <span>本场弹幕</span>
                        <strong>{fp().totalDanmakuCount}</strong>
                      </div>
                    </div>

                    <div class="uid-rooms-strip" aria-label="出没直播间分布">
                      <For each={fp().rooms}>
                        {stat => {
                          const room = createMemo(() => props.roomMap.get(stat.roomId))
                          const name = createMemo(() => historyRoomName(stat, room(), props.followedRooms))
                          return (
                            <button
                              type="button"
                              class="uid-room-pill"
                              disabled={!props.onFocusRoom || !room()}
                              onClick={() => props.onFocusRoom?.(stat.roomId)}
                              title={room() ? `切换到 ${name()}` : name()}
                            >
                              <i style={{ background: room()?.color ?? 'var(--accent)' }} aria-hidden="true" />
                              <span>{name()}</span>
                              <small>
                                {stat.paidAmountRmb > 0 ? `${formatRmb(stat.paidAmountRmb)} · ` : ''}
                                {stat.danmakuCount}条
                              </small>
                            </button>
                          )
                        }}
                      </For>
                    </div>
                  </>
                )}
              </Show>

              <Show when={loading()}>
                <p class="uid-panel-status" role="status">正在查询此 UID 的会话轨迹…</p>
              </Show>
              <Show when={lookup.empty()}>
                <p class="uid-panel-status" role="status">
                  本次会话暂无 UID {uid()} 的进房、发言或送礼记录。{isWatched() ? '已加入盯防。' : '仍可设为盯防。'}
                </p>
              </Show>
            </div>

            <Show when={footprint()?.recentEvents.length}>
              <ol class="uid-events-list" aria-label="该 UID 跨房行动时间线" data-testid="uid-events-list">
                <For each={footprint()!.recentEvents} keyed={item => item.seq}>
                  {item => {
                    const room = createMemo(() => props.roomMap.get(item().roomId))
                    return (
                      <li class={`uid-event-row is-tier-${item().tier}`}>
                        <div class="uid-event-meta">
                          <time datetime={new Date(item().occurredAt).toISOString()}>
                            {clockFormat.format(item().occurredAt)}
                          </time>
                          <span class="uid-event-room dd-room-label" style={{ '--dd-room-color': room()?.color }}>
                            {historyRoomName(item(), room(), props.followedRooms)}
                          </span>
                          <span class={`dd-tier-pill is-tier-${item().tier}`}>
                            {eventAmountLabel(item()) ?? ddEventKindLabels[item().kind]}
                          </span>
                          <Show when={(!props.compact || room()) && props.onJumpContext}>
                            {jump => (
                              <button
                                type="button"
                                class="danmaku-inline-btn uid-ctx-btn"
                                onClick={() => jump()(item())}
                              >
                                ±30s 上下文
                              </button>
                            )}
                          </Show>
                        </div>
                        <p class="uid-event-text">
                          <DanmakuEventBody event={item()} settings={setupForRoom(props.setup, item().roomId)} />
                        </p>
                      </li>
                    )
                  }}
                </For>
              </ol>
            </Show>
          </div>
        )}
      </Show>
    </section>
  )
}
