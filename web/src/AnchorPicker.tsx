import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import {
  Combobox,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  createComboboxController,
} from '@ui-sdk/solid/combobox'
import { AnchorAvatar, useAnchorAvatars } from './AnchorAvatar.tsx'
import { anchorQuery, maxSearchLength, rankAnchors, readAnchor, type Anchor, type AnchorPage } from './anchor-search.ts'
import { Bell, Check, RefreshCw } from './icons.tsx'
import type { DesktopAccountStatus } from './desktop-account.ts'
import { liveApi, parseRoomId, roomIdPattern } from './live-danmaku.ts'
import type { useFollowedAnchors } from './use-followed-anchors.ts'

export type DesktopAccountPickerState = {
  status: DesktopAccountStatus | null
  busy: boolean
  onAuthorize: () => void
  onRefresh: () => void
  onForget: () => void
}

type SearchPage = AnchorPage & { query: string; page: number; failed?: boolean }
type Followings = ReturnType<ReturnType<typeof useFollowedAnchors>['followings']>
const noAnchors: Anchor[] = []
const followingStatus = {
  'loading': '正在同步关注…',
  'bridge-missing': '未检测到 OpenVUP 直播桥接扩展',
  'permission': '未授权关注同步，请在 OpenVUP 直播桥接扩展中授权',
  'signed-out': 'B 站未登录，请先在浏览器登录 B 站',
  'error': '关注同步暂时失败',
} as const

function formatSyncTime(timestamp?: number) {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`
}

export function AnchorPicker(props: {
  active: boolean
  value: string
  disabled: boolean
  followings: Followings
  syncing?: boolean
  lastSyncedAt?: number
  autoJoinCount?: number
  onOpenAutoJoin?: (button: HTMLButtonElement) => void
  desktopAccount?: DesktopAccountPickerState
  known: readonly Anchor[]
  selectedIds?: ReadonlySet<string>
  onToggleSelect?: (anchor: Anchor) => void
  onSync: () => void
  onChange: (value: string) => void
  onPick: (anchor: Anchor) => void
  agentEnabled?: boolean
  agentAuthorizedRoomId?: string | null
  onAgentRoomId?: (roomId: string | null) => void
  autoFocusAddress?: boolean
}) {
  const combobox = createComboboxController<string>()
  let inputEl: HTMLInputElement | undefined
  let listEl: HTMLDivElement | undefined
  let itemTops = new Map<string, number>()
  let initialFocusAttempted = false
  let skipNextSinglePick = false

  const [composing, setComposing] = createSignal(false)
  const [dismissed, setDismissed] = createSignal(false)
  const [loaded, setLoaded] = createSignal<SearchPage | undefined>(undefined)
  const [requested, setRequested] = createSignal({ query: '', page: 1, attempt: 0 })

  const disabled = createMemo(() => props.disabled)
  const autoFocusAddress = createMemo(() => props.autoFocusAddress ?? true)
  const agentEnabled = createMemo(() => props.agentEnabled ?? false)
  const authorizedRoom = createMemo(() => {
    const room = props.agentAuthorizedRoomId
    return agentEnabled() && room ? room : undefined
  })
  const address = createMemo(() => props.value.trim())
  const source = createMemo(() =>
    Boolean(parseRoomId(address())) || /^(?:[a-z][a-z\d+.-]*:\/\/|www\.|live\.bilibili\.com\/)/i.test(address()),
  )
  const query = createMemo(() =>
    !composing() && !source() ? anchorQuery(address()).slice(0, maxSearchLength) : '',
  )
  const page = createMemo(() => {
    const req = requested()
    return req.query === query() ? req.page : 1
  })
  const attempt = createMemo(() => {
    const req = requested()
    return req.query === query() ? req.attempt : 0
  })
  const remote = createMemo(() => {
    const current = loaded()
    return current?.query === query() ? current : undefined
  })
  const followed = createMemo(() => props.followings?.anchors ?? noAnchors)
  const matches = createMemo(() => {
    if (source() || composing()) return []
    const currentQuery = query()
    const nearby = currentQuery ? rankAnchors(currentQuery, props.known, []) : []
    const candidates = new Map([...nearby, ...(remote()?.anchors ?? noAnchors)].map(anchor => [anchor.id, anchor]))
    const ranked = rankAnchors(currentQuery, followed(), [...candidates.values()])
    return currentQuery ? ranked : ranked.slice(0, 24)
  })
  const deferred = createMemo(() => {
    const currentQuery = query()
    const currentMatches = matches()
    return !!currentQuery && requested().query !== currentQuery && !remote()
      && currentMatches.length >= 5 && currentMatches.slice(0, 5).every(anchor => anchor.followed)
  })
  const searching = createMemo(() => !!query() && !deferred() && remote()?.page !== page())
  const listOpen = createMemo(() => matches().length > 0 && !dismissed())
  const isBusySyncing = createMemo(() => Boolean(props.syncing) || props.followings?.status === 'loading')

  useAnchorAvatars(matches, () => props.active && listOpen())

  // Focus the search input once AddRoomForm finishes mounting (including after first lazy load),
  // without interfering with Dialog's captured opener restoration.
  createEffect(
    () => disabled(),
    isDisabled => {
      if (initialFocusAttempted) return
      const input = inputEl
      if (!input) return
      initialFocusAttempted = true
      if (!props.active || isDisabled || !autoFocusAddress()) return
      const dialog = input.closest('[role="dialog"]')
      const active = document.activeElement
      if (!active || active === document.body || active === dialog || dialog?.contains(active)) {
        input.focus({ preventScroll: true })
      }
    },
  )

  createEffect(
    () => ({ query: props.active ? query() : '', page: page(), attempt: attempt(), deferred: deferred() }),
    ({ query: currentQuery, page: currentPage, deferred: isDeferred }) => {
      if (!currentQuery || isDeferred) return
      const lifetime = new AbortController()
      const timer = window.setTimeout(async () => {
        try {
          const params = new URLSearchParams({ q: currentQuery, page: String(currentPage) })
          const response = await fetch(`${liveApi}search?${params}`, {
            signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(6500)]),
          })
          if (!response.ok) throw new Error('搜索失败')
          const result: AnchorPage = await response.json()
          const next = result.anchors.map(readAnchor).filter((anchor): anchor is Anchor => !!anchor)
          if (!lifetime.signal.aborted) {
            setLoaded(previous => ({
              query: currentQuery,
              page: currentPage,
              hasMore: result.hasMore === true,
              anchors: currentPage > 1 && previous?.query === currentQuery ? [...previous.anchors, ...next] : next,
            }))
          }
        } catch {
          if (!lifetime.signal.aborted) {
            setLoaded(previous => ({
              query: currentQuery,
              page: currentPage,
              failed: true,
              hasMore: false,
              anchors: currentPage > 1 && previous?.query === currentQuery ? previous.anchors : [],
            }))
          }
        }
      }, currentPage === 1 ? 60 : 0)
      return () => {
        window.clearTimeout(timer)
        lifetime.abort()
      }
    },
  )

  const matchKey = createMemo(() => (listOpen() ? matches().map(anchor => anchor.id).join(',') : ''))
  createEffect(
    () => ({ open: listOpen(), key: matchKey() }),
    ({ open }) => {
      const container = listEl
      if (!container || !open) {
        itemTops.clear()
        return
      }
      const previous = itemTops
      const next = new Map<string, number>()
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      for (const node of container.querySelectorAll<HTMLElement>('[data-anchor-id]')) {
        const id = node.dataset.anchorId!
        const top = node.getBoundingClientRect().top
        next.set(id, top)
        const before = previous.get(id)
        if (!reduceMotion && before !== undefined) {
          const dy = before - top
          if (Math.abs(dy) >= 2 && Math.abs(dy) < 260) {
            node.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], {
              duration: 180,
              easing: 'cubic-bezier(0.42, 0, 0.58, 1)',
            })
          }
        }
      }
      itemTops = next
    },
  )

  // Capture Ctrl/Meta clicks or multi-toggle checkbox clicks before ComboboxItem runs its single-pick press handler.
  createEffect(
    () => listOpen(),
    open => {
      const container = listEl
      if (!open || !container) return
      const onPointerDownCapture = (event: PointerEvent) => {
        if (!props.onToggleSelect) return
        const target = event.target instanceof Element ? event.target : null
        if (event.ctrlKey || event.metaKey || Boolean(target?.closest('[data-multi-toggle="true"]'))) {
          skipNextSinglePick = true
          event.preventDefault()
        } else {
          skipNextSinglePick = false
        }
      }
      container.addEventListener('pointerdown', onPointerDownCapture, true)
      return () => container.removeEventListener('pointerdown', onPointerDownCapture, true)
    },
  )

  function pick(anchor: Anchor) {
    setDismissed(false)
    props.onAgentRoomId?.(null)
    props.onPick(anchor)
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (event.isComposing || composing()) return
    if (event.key === 'Escape' && listOpen()) {
      event.preventDefault()
      event.stopPropagation()
      combobox.close({ reason: 'escape-key', event })
      return
    }
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && dismissed() && matches().length > 0) {
      setDismissed(false)
      return
    }
    if (event.key === 'Enter') {
      if (listOpen() && combobox.getHighlighted() !== null) return
      const currentQuery = query()
      if (!address() || currentQuery) {
        event.preventDefault()
        const first = matches()[0]
        if (currentQuery && first) pick(first)
      }
    }
  }

  return (
    <div class="anchor-picker">
      <Combobox
        controller={combobox}
        value={null}
        query={props.value}
        open={listOpen()}
        disabled={disabled()}
        filter={false}
        loop={false}
        allowCustomValue
        status={searching() ? 'loading' : remote()?.failed ? 'error' : 'idle'}
        announcement={() => null}
        onQueryChange={(nextQuery, details) => {
          if (details.source === 'agent') {
            if (!agentEnabled()) return
            const trimmed = nextQuery.trim()
            if (trimmed === '') {
              setDismissed(true)
              setRequested({ query: '', page: 1, attempt: 0 })
              props.onAgentRoomId?.(null)
              props.onChange('')
              return
            }
            if (!roomIdPattern.test(trimmed)) return
            setDismissed(true)
            setRequested({ query: '', page: 1, attempt: 0 })
            props.onAgentRoomId?.(trimmed)
            props.onChange(trimmed)
            return
          }
          if (details.reason !== 'input-change') return
          setDismissed(false)
          setRequested({ query: '', page: 1, attempt: 0 })
          props.onAgentRoomId?.(null)
          props.onChange(nextQuery)
        }}
        onValueChange={(nextValue, details) => {
          if (details.reason !== 'item-press' || !nextValue) return
          if (skipNextSinglePick) {
            skipNextSinglePick = false
            return
          }
          const chosen = matches().find(anchor => anchor.id === nextValue)
          if (chosen) pick(chosen)
        }}
        onOpenChange={(next, details) => {
          if (!next) {
            if (details.reason === 'escape-key') {
              setDismissed(true)
            } else if (details.reason === 'focus-out' || details.reason === 'outside-press') {
              details.cancel()
            }
          } else if (matches().length > 0) {
            setDismissed(false)
          } else {
            details.cancel()
          }
        }}
      >
        <div class="anchor-picker-field">
          <ComboboxLabel
            data-agent-capability={agentEnabled() ? 'add-source.room-id' : undefined}
            data-agent-authorized-room={authorizedRoom()}
          >
            直播源地址
          </ComboboxLabel>
          <ComboboxInput
            ref={el => { inputEl = el }}
            data-autofocus={autoFocusAddress() ? '' : undefined}
            data-agent-capability={agentEnabled() ? 'add-source.room-id' : undefined}
            data-agent-secret={agentEnabled() ? '' : undefined}
            data-agent-authorized-room={authorizedRoom()}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={event => {
              setComposing(false)
              if (event.currentTarget.value !== props.value) {
                setDismissed(false)
                setRequested({ query: '', page: 1, attempt: 0 })
                props.onAgentRoomId?.(null)
                props.onChange(event.currentTarget.value)
              }
            }}
            placeholder="搜索主播，或填写直播间链接、房间号、HLS 地址"
          />
        </div>
        <Show when={props.desktopAccount || props.followings}>
          <Show
            when={props.desktopAccount}
            fallback={(
              <Show when={props.followings}>
                {currentFollowings => (
                  <div class="anchor-status anchor-following-bar" data-agent-hidden="">
                    <span role="status" class="anchor-status-text">
                      {(() => {
                        if (props.syncing) return '正在刷新关注列表…'
                        const status = currentFollowings().status
                        if (status !== 'ready') return followingStatus[status]
                        const countText = followed().length ? `已同步 ${followed().length} 位关注主播` : '暂无关注主播'
                        const stamp = formatSyncTime(props.lastSyncedAt)
                        return stamp ? `${countText} · ${stamp}` : countText
                      })()}
                    </span>
                    <div class="anchor-status-actions">
                      <button
                        class="quiet-button compact-btn anchor-sync-btn"
                        type="button"
                        disabled={isBusySyncing()}
                        aria-label="手动刷新关注列表"
                        onClick={() => props.onSync()}
                      >
                        <RefreshCw size={12} class={isBusySyncing() ? 'feedback-spin' : undefined} aria-hidden="true" />
                        {isBusySyncing() ? '同步中…' : currentFollowings().status === 'bridge-missing' ? '重新检测' : '同步关注'}
                      </button>
                      <Show when={props.onOpenAutoJoin && followed().length > 0}>
                        <button
                          class="quiet-button compact-btn anchor-autojoin-btn"
                          type="button"
                          onClick={event => props.onOpenAutoJoin?.(event.currentTarget)}
                        >
                          <Bell size={12} aria-hidden="true" />
                          <span>开播自动加入</span>
                          <Show when={(props.autoJoinCount ?? 0) > 0}>
                            <em class="anchor-count-badge">{props.autoJoinCount}</em>
                          </Show>
                        </button>
                      </Show>
                    </div>
                  </div>
                )}
              </Show>
            )}
          >
            {desktop => {
              const info = createMemo(() => {
                const state = desktop().status
                const followStatus = props.followings?.status
                if (!state || state.phase === 'checking' || followStatus === 'loading') {
                  return {
                    text: followed().length ? `正在刷新本机 B 站关注…（已缓存 ${followed().length} 位）` : '正在同步本机 B 站关注…',
                    action: null as null | { label: string; run: () => void },
                  }
                }
                if (state.phase === 'authorizing') {
                  return { text: '正在等待本机 B 站登录完成…', action: null }
                }
                if (state.phase === 'revoking') {
                  return { text: '正在清除本机 B 站登录数据…', action: null }
                }
                if (state.phase === 'ready' && followStatus === 'ready') {
                  const countText = followed().length ? `已同步 ${followed().length} 位关注主播` : '暂无关注主播'
                  const stamp = formatSyncTime(props.lastSyncedAt ?? state.followingsUpdatedAt ?? state.updatedAt ?? undefined)
                  return {
                    text: stamp ? `${countText} · ${stamp}` : countText,
                    action: { label: '刷新关注', run: desktop().onRefresh },
                  }
                }
                if (state.phase === 'expired' || followStatus === 'signed-out') {
                  return {
                    text: state.error ?? '本机 B 站登录已过期，请重新登录',
                    action: { label: '重新登录', run: desktop().onAuthorize },
                  }
                }
                if (state.purgePending) {
                  return {
                    text: state.error ?? '尚未完成清除本机 B 站登录数据，请重试撤销',
                    action: { label: '重试撤销', run: desktop().onForget },
                  }
                }
                if (state.phase === 'error' || followStatus === 'error') {
                  return {
                    text: state.error ?? '本机 B 站关注同步暂时失败',
                    action: state.authorized
                      ? { label: '重试', run: desktop().onRefresh }
                      : { label: '重新登录', run: desktop().onAuthorize },
                  }
                }
                return {
                  text: state.error ?? '未登录本机 B 站账号，登录后可优先搜索关注主播',
                  action: { label: '本机 B站登录', run: desktop().onAuthorize },
                }
              })
              return (
                <div class="anchor-status anchor-following-bar" data-agent-hidden="">
                  <span role="status" class="anchor-status-text">{info().text}</span>
                  <div class="anchor-status-actions">
                    <Show when={info().action}>
                      {action => (
                        <button
                          class="quiet-button compact-btn anchor-sync-btn"
                          type="button"
                          disabled={desktop().busy}
                          onClick={() => action().run()}
                        >
                          {action().label}
                        </button>
                      )}
                    </Show>
                    <Show when={props.onOpenAutoJoin && followed().length > 0}>
                      <button
                        class="quiet-button compact-btn anchor-autojoin-btn"
                        type="button"
                        onClick={event => props.onOpenAutoJoin?.(event.currentTarget)}
                      >
                        <Bell size={12} aria-hidden="true" />
                        <span>开播自动加入</span>
                        <Show when={(props.autoJoinCount ?? 0) > 0}>
                          <em class="anchor-count-badge">{props.autoJoinCount}</em>
                        </Show>
                      </button>
                    </Show>
                  </div>
                </div>
              )
            }}
          </Show>
        </Show>
        <Show when={listOpen()}>
          <Show when={props.onToggleSelect}>
            <div class="anchor-multiselect-tip" data-agent-hidden="">
              单击选择单个房间 · 按住 <kbd>Ctrl</kbd> / <kbd>⌘</kbd> 点击或点右侧勾选可多选批量加入
            </div>
          </Show>
          <ComboboxList ref={el => { listEl = el }} class="anchor-results" aria-label="主播搜索结果">
            <For each={matches()} keyed={anchor => anchor.id}>
              {anchor => {
                const isMultiSelected = createMemo(() => Boolean(props.selectedIds?.has(anchor().id)))
                return (
                  <ComboboxItem
                    value={anchor().id}
                    label={anchor().name}
                    data-anchor-id={anchor().id}
                    data-multi-selected={isMultiSelected() ? 'true' : undefined}
                    class={isMultiSelected() ? 'is-multi-selected' : undefined}
                    onClick={event => {
                      const target = event.target instanceof Element ? event.target : null
                      const isMultiAction = event.ctrlKey || event.metaKey || Boolean(target?.closest('[data-multi-toggle="true"]'))
                      if (isMultiAction && props.onToggleSelect) {
                        event.preventDefault()
                        event.stopPropagation()
                        skipNextSinglePick = false
                        props.onToggleSelect(anchor())
                      }
                    }}
                  >
                    <span class="anchor-option-main">
                      <AnchorAvatar
                        roomId={anchor().id}
                        name={anchor().name}
                        avatar={anchor().avatar}
                        live={anchor().live}
                        size={30}
                      />
                      <span class="anchor-option-text">
                        <span class="anchor-option-heading">
                          <strong>{anchor().name}</strong>
                          <Show
                            when={anchor().followed}
                            fallback={<small class="anchor-tag-public">公开</small>}
                          >
                            <small class="anchor-tag-followed">已关注</small>
                          </Show>
                        </span>
                        <Show when={anchor().title}>
                          {title => <small class="anchor-title">{title()}</small>}
                        </Show>
                      </span>
                    </span>
                    <span class="anchor-option-tail">
                      <span class={['anchor-live-pill', { 'is-live': anchor().live === true, 'is-unknown': anchor().live === null }]}>
                        {anchor().live === null ? '状态未知' : anchor().live ? '直播中' : '未开播'}
                      </span>
                      <Show when={props.onToggleSelect}>
                        <span
                          class={['anchor-multi-check', { 'is-checked': isMultiSelected() }]}
                          data-multi-toggle="true"
                          title={isMultiSelected() ? '取消多选' : '加入批量选择'}
                          aria-hidden="true"
                        >
                          <Show when={isMultiSelected()}>
                            <Check size={11} strokeWidth={3} />
                          </Show>
                        </span>
                      </Show>
                    </span>
                  </ComboboxItem>
                )
              }}
            </For>
          </ComboboxList>
        </Show>
      </Combobox>
      <Show when={query()}>
        <div class="anchor-status" aria-live="polite" data-agent-hidden="">
          <Switch>
            <Match when={searching()}>
              <span>{matches().length ? '正在补充 B 站搜索结果…' : '正在搜索 B 站主播…'}</span>
            </Match>
            <Match when={remote()?.failed}>
              <>
                <span>暂时无法搜索 B 站主播</span>
                <button
                  type="button"
                  class="quiet-button"
                  onClick={() => {
                    setDismissed(false)
                    setLoaded(undefined)
                    setRequested({ query: query(), page: 1, attempt: attempt() + 1 })
                  }}
                >
                  重试
                </button>
              </>
            </Match>
            <Match when={!matches().length}>
              <span>没有找到相关的直播间</span>
            </Match>
          </Switch>
          <Show when={!searching() && (deferred() || remote()?.hasMore)}>
            <button
              type="button"
              class="quiet-button"
              onClick={() => {
                setDismissed(false)
                setRequested({ query: query(), page: deferred() ? 1 : page() + 1, attempt: attempt() })
              }}
            >
              更多结果
            </button>
          </Show>
        </div>
      </Show>
    </div>
  )
}
