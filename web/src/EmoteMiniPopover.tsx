import { For, Show } from 'solid-js'
import { RefreshCw, X } from './icons.tsx'
import type { RoomEmoteCatalog, RoomEmoteItem, RoomEmotePack } from './live-danmaku.ts'

export function EmoteMiniPopover(props: {
  roomName?: string
  loading: boolean
  sending: boolean
  desktopMode?: boolean
  desktopSignedIn?: boolean
  desktopBlockReason?: string
  catalog?: RoomEmoteCatalog
  roomPacks: readonly RoomEmotePack[]
  replayPacks: readonly RoomEmotePack[]
  generalPacks: readonly RoomEmotePack[]
  activeReplayEmoteUnique?: string
  onRefresh: () => void
  onPickEmote: (emote: RoomEmoteItem, isReplay?: boolean) => void
  onClose: () => void
}) {
  return (
    <div
      class="composer-popover emote-popover"
      role="region"
      aria-label="直播间表情包"
      data-testid="emote-picker"
    >
      <div class="composer-popover-head">
        <span>
          <strong>房间表情</strong>
          <Show when={props.roomName}>
            {name => <small class="composer-popover-sub">{name()}</small>}
          </Show>
        </span>
        <div class="composer-popover-head-actions">
          <button
            type="button"
            class="icon-button composer-mini-icon-btn"
            aria-label="刷新表情"
            title="刷新表情"
            onClick={() => props.onRefresh()}
          >
            <RefreshCw size={12} />
          </button>
          <button
            type="button"
            class="icon-button composer-mini-icon-btn"
            aria-label="关闭表情包"
            onClick={() => props.onClose()}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      <Show
        when={!props.loading}
        fallback={<p class="composer-popover-empty">正在加载直播间表情…</p>}
      >
        <div class="emote-packs-scroll">
          <For
            each={props.roomPacks}
            keyed={pack => pack.id}
            fallback={(
              <div class="composer-popover-hint-row">
                <p class="composer-popover-hint">
                  {props.catalog?.notice ?? (
                    !props.desktopMode
                      ? '请在桥接扩展中授权读取直播间表情，切房自动同步。'
                      : props.desktopSignedIn && props.catalog?.source === 'desktop'
                        ? '当前直播间暂无可用的专属表情。'
                        : '请先在顶栏登录本机 B 站账号以读取房间专属表情。'
                  )}
                </p>
                <button
                  type="button"
                  class="quiet-button compact-btn"
                  onClick={() => props.onRefresh()}
                >
                  刷新表情
                </button>
              </div>
            )}
          >
            {pack => (
              <div class="emote-pack">
                <h4>{pack().name} <span>专属</span></h4>
                <div class="emote-grid">
                  <For each={pack().emotes} keyed={emote => emote.unique}>
                    {emote => (
                      <button
                        type="button"
                        class="emote-item is-room"
                        disabled={emote().unlocked === false || props.sending}
                        title={emote().unlocked === false
                          ? `${emote().token}（未解锁）`
                          : props.desktopBlockReason
                            ? `${emote().token}（${props.desktopBlockReason}）`
                            : `点击直接发送 ${emote().token}`}
                        aria-label={props.desktopBlockReason ? `查看房间表情 ${emote().token}` : `发送房间表情 ${emote().token}`}
                        onClick={() => props.onPickEmote(emote())}
                      >
                        <Show when={emote().url} fallback={<span>{emote().token}</span>}>
                          {url => <img src={url()} alt={emote().token} referrerpolicy="no-referrer" />}
                        </Show>
                        <small>{emote().token.replace(/^\[|\]$/g, '')}</small>
                      </button>
                    )}
                  </For>
                </div>
              </div>
            )}
          </For>

          <For each={props.replayPacks} keyed={pack => pack.id}>
            {pack => (
              <div class="emote-pack" data-testid="replay-emote-pack">
                <h4>{pack().name} <span class="is-replay">仅本地回放</span></h4>
                <div class="emote-grid">
                  <For each={pack().emotes} keyed={emote => emote.unique}>
                    {emote => (
                      <button
                        type="button"
                        class={[
                          'emote-item',
                          'is-replay',
                          { 'is-selected': props.activeReplayEmoteUnique === emote().unique },
                        ]}
                        disabled={props.sending}
                        title={`带入发送框（仅本地预览与回显） ${emote().token}`}
                        aria-label={`选择本地回放表情 ${emote().token}`}
                        onClick={() => props.onPickEmote(emote(), true)}
                      >
                        <Show when={emote().url} fallback={<span>{emote().token}</span>}>
                          {url => <img src={url()} alt={emote().token} referrerpolicy="no-referrer" />}
                        </Show>
                        <small>{emote().token.replace(/^\[|\]$/g, '')}</small>
                      </button>
                    )}
                  </For>
                </div>
              </div>
            )}
          </For>

          <For each={props.generalPacks} keyed={pack => pack.id}>
            {pack => (
              <div class="emote-pack">
                <h4>{pack().name}</h4>
                <div class="emote-grid is-text">
                  <For each={pack().emotes} keyed={emote => emote.unique}>
                    {emote => (
                      <button
                        type="button"
                        class="emote-item"
                        disabled={props.sending}
                        aria-label={`插入表情 ${emote().token}`}
                        onClick={() => props.onPickEmote(emote())}
                      >
                        <Show when={emote().url} fallback={<span>{emote().token}</span>}>
                          {url => <img src={url()} alt={emote().token} referrerpolicy="no-referrer" />}
                        </Show>
                      </button>
                    )}
                  </For>
                </div>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}
