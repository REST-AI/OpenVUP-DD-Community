import { createViewMotion } from './view-motion.ts'
import { createDialogSession } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import type { DialogFinalFocus } from '@ui-sdk/solid/dialog'
import { AnchorAvatar, useAnchorAvatars } from './AnchorAvatar.tsx'
import { AutoJoinGrid } from './AutoJoinModal.tsx'
import { copyText } from './clipboard.ts'
import type { Anchor } from './anchor-search.ts'
import {
  Bell,
  Check,
  Copy,
  ExternalLink,
  Layers,
  Pin,
  Plus,
  Radio,
  RefreshCw,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from './icons.tsx'
import type { ManualPan } from './mixer.ts'
import { Modal } from './Modal.tsx'
import type { Room } from './RoomTile.tsx'
import type { FollowState } from './use-followed-anchors.ts'

export type SourcesPanelTab = 'active' | 'autojoin' | 'watch'

export type SourceOriginInfo = {
  kind: 'autojoin' | 'bili-manual' | 'hls' | 'fixture'
  badge: string
  detail: string
  host?: string
  roomId?: string
}

export function describeRoomOrigin(room: Room): SourceOriginInfo {
  if (room.fixture) {
    return {
      kind: 'fixture',
      badge: '本地样本',
      detail: '内置调试回放样本',
    }
  }
  if (room.bili) {
    const isAuto = room.autoJoinOrder !== undefined
    return {
      kind: isAuto ? 'autojoin' : 'bili-manual',
      badge: isAuto ? '开播自动加入' : 'B站手动接入',
      detail: `B站直播间 · ${room.bili.id}`,
      host: room.bili.name,
      roomId: room.bili.id,
    }
  }
  let hostLabel = '自定义流媒体'
  if (room.url) {
    try {
      hostLabel = new URL(room.url).hostname
    } catch {
      hostLabel = room.url.slice(0, 40)
    }
  }
  return {
    kind: 'hls',
    badge: '自定义 HLS',
    detail: hostLabel,
  }
}

export function SourcesPanel(props: {
  open: boolean
  initialTab?: SourcesPanelTab
  rooms: readonly Room[]
  roomLimit: number
  focusedId?: string
  pinnedIds: readonly string[]
  mutes: ReadonlySet<string>
  manualPans: ReadonlyMap<string, ManualPan>
  singlePane: boolean
  visibleIds: readonly string[]
  liveAccess: boolean
  liveLoading: boolean
  followings: FollowState | undefined
  followingsSyncing: boolean
  quickJoinFollowOnly: boolean
  onQuickJoinFollowOnlyChange: (value: boolean) => void
  autoJoinIds: string[]
  watched: Record<string, string>
  roomDraft: string
  onRoomDraftChange: (value: string) => void
  onLoadSpecified: () => void
  onWatchRoom: () => void
  onDropWatch: (roomId: string) => void
  onSaveAutoJoin: (ids: string[]) => void
  onSyncFollowings: () => void
  onOpenAdd: (button: HTMLButtonElement) => void
  onFocusRoom: (roomId: string) => void
  onTogglePin: (roomId: string) => void
  onToggleMute: (roomId: string) => void
  onRemoveRoom: (roomId: string) => void
  onDismiss: () => void
  finalFocus?: DialogFinalFocus
}) {
  const session = createDialogSession(() => props.open)
  return (
    <Modal
      open={props.open}
      title="直播来源"
      closeLabel="关闭直播来源面板"
      className="sources-dialog"
      onDismiss={props.onDismiss}
      finalFocus={props.finalFocus}
    >
      <Show when={session()} keyed>
        <SourcesPanelBody
          active={props.open}
          initialTab={props.initialTab ?? 'active'}
          rooms={props.rooms}
          roomLimit={props.roomLimit}
          focusedId={props.focusedId}
          pinnedIds={props.pinnedIds}
          mutes={props.mutes}
          manualPans={props.manualPans}
          singlePane={props.singlePane}
          visibleIds={props.visibleIds}
          liveAccess={props.liveAccess}
          liveLoading={props.liveLoading}
          followings={props.followings}
          followingsSyncing={props.followingsSyncing}
          quickJoinFollowOnly={props.quickJoinFollowOnly}
          onQuickJoinFollowOnlyChange={props.onQuickJoinFollowOnlyChange}
          autoJoinIds={props.autoJoinIds}
          watched={props.watched}
          roomDraft={props.roomDraft}
          onRoomDraftChange={props.onRoomDraftChange}
          onLoadSpecified={props.onLoadSpecified}
          onWatchRoom={props.onWatchRoom}
          onDropWatch={props.onDropWatch}
          onSaveAutoJoin={props.onSaveAutoJoin}
          onSyncFollowings={props.onSyncFollowings}
          onOpenAdd={props.onOpenAdd}
          onFocusRoom={props.onFocusRoom}
          onTogglePin={props.onTogglePin}
          onToggleMute={props.onToggleMute}
          onRemoveRoom={props.onRemoveRoom}
        />
      </Show>
    </Modal>
  )
}

function SourcesPanelBody(props: {
  active: boolean
  initialTab: SourcesPanelTab
  rooms: readonly Room[]
  roomLimit: number
  focusedId?: string
  pinnedIds: readonly string[]
  mutes: ReadonlySet<string>
  manualPans: ReadonlyMap<string, ManualPan>
  singlePane: boolean
  visibleIds: readonly string[]
  liveAccess: boolean
  liveLoading: boolean
  followings: FollowState | undefined
  followingsSyncing: boolean
  quickJoinFollowOnly: boolean
  onQuickJoinFollowOnlyChange: (value: boolean) => void
  autoJoinIds: string[]
  watched: Record<string, string>
  roomDraft: string
  onRoomDraftChange: (value: string) => void
  onLoadSpecified: () => void
  onWatchRoom: () => void
  onDropWatch: (roomId: string) => void
  onSaveAutoJoin: (ids: string[]) => void
  onSyncFollowings: () => void
  onOpenAdd: (button: HTMLButtonElement) => void
  onFocusRoom: (roomId: string) => void
  onTogglePin: (roomId: string) => void
  onToggleMute: (roomId: string) => void
  onRemoveRoom: (roomId: string) => void
}) {
  const [tab, setTab] = createSignal<SourcesPanelTab>(props.initialTab)
  let body: HTMLDivElement | undefined
  createViewMotion(
    () => ['active', 'autojoin', 'watch'].indexOf(tab()),
    () => body?.querySelector<HTMLElement>('.sources-grid, .sources-empty-state, .sources-watch-pane, .autojoin-body'),
  )
  const [copiedKey, setCopiedKey] = createSignal('')

  createEffect(
    () => props.initialTab,
    next => { setTab(next) },
  )

  const followedMap = createMemo(() => {
    const map = new Map<string, Anchor>()
    for (const anchor of props.followings?.anchors ?? []) map.set(anchor.id, anchor)
    return map
  })

  const biliAnchorsForAvatars = createMemo<Anchor[]>(() =>
    props.rooms.flatMap(room => {
      if (!room.bili) return []
      const followed = followedMap().get(room.bili.id)
      return [{
        id: room.bili.id,
        name: room.name,
        title: room.bili.title,
        live: room.bili.live,
        popularity: null,
        avatar: followed?.avatar,
      }]
    }),
  )

  useAnchorAvatars(biliAnchorsForAvatars, () => props.active && tab() === 'active')

  const autoJoinActiveCount = createMemo(() =>
    props.rooms.filter(room => room.autoJoinOrder !== undefined).length,
  )
  const biliCount = createMemo(() => props.rooms.filter(room => Boolean(room.bili)).length)
  const autoJoinSubscribedCount = createMemo(() => {
    const followed = followedMap()
    return props.autoJoinIds.filter(id => followed.has(id)).length
  })
  const watchedEntries = createMemo(() => Object.entries(props.watched))

  async function handleCopy(key: string, value: string) {
    if (await copyText(value)) {
      setCopiedKey(key)
      window.setTimeout(() => {
        setCopiedKey(prev => (prev === key ? '' : prev))
      }, 1500)
    }
  }

  return (
    <div ref={el => { body = el }} class="sources-panel-body" data-testid="sources-panel-body">
      <div class="sources-panel-header">
        <div class="sources-panel-tabs" role="tablist" aria-label="直播来源分类">
          <button
            type="button"
            role="tab"
            aria-selected={tab() === 'active' ? 'true' : 'false'}
            class={['autojoin-tab', { 'is-active': tab() === 'active' }]}
            onClick={() => setTab('active')}
          >
            <Layers size={12} aria-hidden="true" />
            当前来源 <em>{props.rooms.length}</em>
          </button>
          <Show when={props.liveAccess}>
            <button
              type="button"
              role="tab"
              aria-selected={tab() === 'autojoin' ? 'true' : 'false'}
              class={['autojoin-tab', { 'is-active': tab() === 'autojoin' }]}
              onClick={() => setTab('autojoin')}
            >
              <Bell size={12} aria-hidden="true" />
              开播自动加入 <em>{autoJoinSubscribedCount()}</em>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab() === 'watch' ? 'true' : 'false'}
              class={['autojoin-tab', { 'is-active': tab() === 'watch' }]}
              onClick={() => setTab('watch')}
            >
              <Radio size={12} aria-hidden="true" />
              指定频道与提醒 <em>{watchedEntries().length}</em>
            </button>
          </Show>
        </div>

        <div class="sources-panel-actions">
          <Show when={props.liveAccess}>
            <label
              class="sources-follow-only"
              title="开启后，快速接入仅接入已关注且正在开播的直播间，不自动用公开在播补齐"
              data-testid="quick-join-follow-only-label"
            >
              <input
                class="dd-check"
                type="checkbox"
                data-testid="quick-join-follow-only"
                checked={props.quickJoinFollowOnly}
                onChange={event => props.onQuickJoinFollowOnlyChange(event.currentTarget.checked)}
              />
              仅接入关注
            </label>
            <button
              type="button"
              class="quiet-button compact-btn"
              disabled={props.followingsSyncing}
              onClick={() => props.onSyncFollowings()}
            >
              <RefreshCw size={12} class={props.followingsSyncing ? 'feedback-spin' : undefined} aria-hidden="true" />
              {props.followingsSyncing ? '同步中' : '同步关注'}
            </button>
          </Show>
          <button
            type="button"
            class="add-button compact-btn"
            disabled={props.rooms.length >= props.roomLimit}
            onClick={event => props.onOpenAdd(event.currentTarget)}
          >
            <Plus size={13} aria-hidden="true" />添加直播源
          </button>
        </div>
      </div>

      <Switch>
        <Match when={tab() === 'active'}>
          <div class="sources-summary-strip" role="status">
            <span>观看台共 <strong>{props.rooms.length}</strong> / {props.roomLimit} 路</span>
            <Show when={biliCount() > 0}>
              <span>B站直播 <strong>{biliCount()}</strong> 路</span>
            </Show>
            <Show when={autoJoinActiveCount() > 0}>
              <span>自动加入 <strong>{autoJoinActiveCount()}</strong> 路</span>
            </Show>
            <Show when={props.liveAccess}>
              <span>开播自动加入名单 <strong>{autoJoinSubscribedCount()}</strong> 位</span>
            </Show>
          </div>

          <Show
            when={props.rooms.length > 0}
            fallback={(
              <div class="sources-empty-state">
                <Radio size={26} aria-hidden="true" />
                <p>观看台还没有任何直播来源。</p>
                <button type="button" class="add-button" onClick={event => props.onOpenAdd(event.currentTarget)}>
                  <Plus size={14} aria-hidden="true" />添加第一个直播源
                </button>
              </div>
            )}
          >
            <div class="sources-grid" role="list" aria-label="当前观看台直播来源" data-testid="sources-active-grid">
              <For each={props.rooms} keyed={room => room.id}>
                {room => {
                  const origin = createMemo(() => describeRoomOrigin(room()))
                  const isFocused = createMemo(() => props.focusedId === room().id)
                  const pinIndex = createMemo(() => props.pinnedIds.indexOf(room().id))
                  const isPinned = createMemo(() => pinIndex() >= 0)
                  const isMuted = createMemo(() => props.mutes.has(room().id))
                  const pan = createMemo(() => props.manualPans.get(room().id))
                  const canPin = createMemo(() => !props.singlePane && props.visibleIds.includes(room().id))
                  const followed = createMemo(() => (room().bili ? followedMap().get(room().bili!.id) : undefined))
                  const isAutoJoinSubscribed = createMemo(() =>
                    Boolean(room().bili && props.autoJoinIds.includes(room().bili!.id)),
                  )
                  const copyIdKey = createMemo(() => `room:${room().id}`)

                  return (
                    <article
                      class={['source-card', { 'is-focused': isFocused(), 'is-pinned': isPinned() }]}
                      role="listitem"
                      data-testid="source-card"
                      data-origin-kind={origin().kind}
                    >
                      <div class="source-card-top">
                        <Show
                          when={room().bili}
                          fallback={(
                            <span class="source-card-fallback-avatar" aria-hidden="true">
                              <Radio size={16} />
                            </span>
                          )}
                        >
                          {bili => (
                            <AnchorAvatar
                              roomId={bili().id}
                              name={room().name}
                              avatar={followed()?.avatar}
                              live={bili().live}
                              size={38}
                            />
                          )}
                        </Show>
                        <div class="source-card-identity">
                          <div class="source-card-title-row">
                            <strong class="source-card-name" title={room().name}>{room().name}</strong>
                            <Show when={room().bili}>
                              {bili => (
                                <span
                                  class={[
                                    'anchor-live-pill',
                                    { 'is-live': bili().live === true, 'is-unknown': bili().live === null },
                                  ]}
                                >
                                  {bili().live === null ? '状态未知' : bili().live ? '直播中' : '未开播'}
                                </span>
                              )}
                            </Show>
                          </div>
                          <p class="source-card-subtitle" title={room().bili?.title || origin().detail}>
                            {room().bili?.title || origin().detail}
                          </p>
                        </div>
                      </div>

                      <div class="source-card-meta">
                        <span class={`source-origin-badge is-${origin().kind}`}>{origin().badge}</span>
                        <Show when={origin().roomId}>
                          {roomId => (
                            <button
                              type="button"
                              class="source-id-chip"
                              title={`复制直播间房号 ${roomId()}`}
                              onClick={() => void handleCopy(copyIdKey(), roomId())}
                            >
                              <span>房号 {roomId()}</span>
                              <Show when={copiedKey() === copyIdKey()} fallback={<Copy size={10} aria-hidden="true" />}>
                                <Check size={10} aria-hidden="true" />
                              </Show>
                            </button>
                          )}
                        </Show>
                        <Show when={isAutoJoinSubscribed() && origin().kind !== 'autojoin'}>
                          <span class="source-tag is-auto">已设自动加入</span>
                        </Show>
                        <Show when={isPinned()}>
                          <span class="source-tag is-pin">{props.pinnedIds.length > 1 ? `主${pinIndex() + 1}` : '主焦点'}</span>
                        </Show>
                        <Show when={pan() !== undefined}>
                          <span class="source-tag">{pan() === -1 ? '左声道' : pan() === 1 ? '右声道' : '居中'}</span>
                        </Show>
                      </div>

                      <div class="source-card-actions">
                        <button
                          type="button"
                          class={['quiet-button compact-btn', { 'is-active': isFocused() }]}
                          onClick={() => props.onFocusRoom(room().id)}
                        >
                          {isFocused() ? '当前焦点' : '聚焦画面'}
                        </button>
                        <Show when={canPin()}>
                          <button
                            type="button"
                            class={['icon-button source-action-icon', { 'is-active': isPinned() }]}
                            aria-label={(isPinned() ? '移出主焦点 ' : '加入主焦点 ') + room().name}
                            title={isPinned() ? '移出主焦点' : '加入主焦点'}
                            onClick={() => props.onTogglePin(room().id)}
                          >
                            <Pin size={13} />
                          </button>
                        </Show>
                        <button
                          type="button"
                          class={['icon-button source-action-icon', { 'is-muted': isMuted() }]}
                          aria-label={(isMuted() ? '取消静音 ' : '静音 ') + room().name}
                          title={isMuted() ? '取消静音' : '静音'}
                          onClick={() => props.onToggleMute(room().id)}
                        >
                          <Show when={isMuted()} fallback={<Volume2 size={13} />}>
                            <VolumeX size={13} />
                          </Show>
                        </button>
                        <Show when={room().bili}>
                          {bili => (
                            <a
                              class="icon-button source-action-icon"
                              href={`https://live.bilibili.com/${bili().id}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`在 B 站打开 ${room().name}`}
                              title="在 B 站打开直播间"
                            >
                              <ExternalLink size={13} />
                            </a>
                          )}
                        </Show>
                        <button
                          type="button"
                          class="icon-button source-action-icon is-danger"
                          aria-label={`移除来源 ${room().name}`}
                          title="移出观看台"
                          onClick={() => props.onRemoveRoom(room().id)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </article>
                  )
                }}
              </For>
            </div>
          </Show>
        </Match>

        <Match when={tab() === 'autojoin'}>
          <Show
            when={(props.followings?.anchors.length ?? 0) > 0}
            fallback={(
              <div class="sources-empty-state">
                <Bell size={26} aria-hidden="true" />
                <p>尚未同步关注主播列表，同步后即可按大网格配置开播自动加入。</p>
                <button
                  type="button"
                  class="add-button"
                  disabled={props.followingsSyncing}
                  onClick={() => props.onSyncFollowings()}
                >
                  <RefreshCw size={14} class={props.followingsSyncing ? 'feedback-spin' : undefined} aria-hidden="true" />
                  {props.followingsSyncing ? '正在同步关注…' : '立即同步关注列表'}
                </button>
              </div>
            )}
          >
            <AutoJoinGrid
              active={props.active}
              anchors={props.followings?.anchors ?? []}
              initial={props.autoJoinIds}
              onSave={props.onSaveAutoJoin}
            />
          </Show>
        </Match>

        <Match when={tab() === 'watch'}>
          <div class="sources-watch-pane">
            <p class="autojoin-desc">
              输入 B 站直播间房号或分享链接，可直接接入指定频道或加入开播/下播提醒监测。
            </p>
            <div class="sources-watch-form">
              <input
                value={props.roomDraft}
                aria-label="指定频道房号或分享链接"
                placeholder="输入 B 站房号或分享链接（接入指定频道支持多个）"
                onInput={event => props.onRoomDraftChange(event.currentTarget.value)}
              />
              <button
                type="button"
                class="add-button compact-btn"
                disabled={!props.roomDraft.trim() || props.liveLoading}
                onClick={() => props.onLoadSpecified()}
              >
                接入指定频道
              </button>
              <button
                type="button"
                class="quiet-button compact-btn"
                disabled={!props.roomDraft.trim()}
                onClick={() => props.onWatchRoom()}
              >
                <Bell size={12} aria-hidden="true" />关注开播和下播
              </button>
            </div>
            <Show
              when={watchedEntries().length > 0}
              fallback={<p class="empty-inline">暂未添加开播/下播提醒频道。</p>}
            >
              <div class="sources-watch-grid" role="list" aria-label="已关注开播提醒的频道">
                <For each={watchedEntries()} keyed={([id]) => id}>
                  {entry => (
                    <div class="source-watch-card" role="listitem">
                      <div class="source-watch-info">
                        <strong>{entry()[1]}</strong>
                        <small>房号 {entry()[0]}</small>
                      </div>
                      <button
                        type="button"
                        class="icon-button"
                        aria-label={'取消关注 ' + entry()[1]}
                        onClick={() => props.onDropWatch(entry()[0])}
                      >
                        <X size={14} />
                      </button>
                    </div>
                  )}
                </For>
              </div>
            </Show>
            <p class="capability-note">
              当前通过打开中的页面轮询与前台恢复检测；跨设备同步关注名单、多 B 站账号绑定与挂起推送待后端接入。
            </p>
          </div>
        </Match>
      </Switch>
    </div>
  )
}
