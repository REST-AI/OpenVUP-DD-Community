import { createViewMotion } from './view-motion.ts'
import { createDialogSession } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { Checkbox, CheckboxGroup } from '@ui-sdk/solid/checkbox'
import { DialogClose, type DialogFinalFocus } from '@ui-sdk/solid/dialog'
import { AnchorAvatar, useAnchorAvatars } from './AnchorAvatar.tsx'
import { anchorQuery, type Anchor } from './anchor-search.ts'
import { Check, Search } from './icons.tsx'
import { Modal } from './Modal.tsx'

type FilterTab = 'all' | 'live' | 'selected'

export function AutoJoinModal(props: {
  open: boolean
  anchors: Anchor[]
  initial: string[]
  onDismiss: () => void
  onSave: (ids: string[]) => void
  finalFocus?: DialogFinalFocus
  motionOrigin?: () => DOMRect | null | undefined
}) {
  const session = createDialogSession(() => props.open)
  return (
    <Modal
      open={props.open}
      title="开播自动加入"
      className="autojoin-dialog"
      onDismiss={props.onDismiss}
      finalFocus={props.finalFocus}
      motionOrigin={props.motionOrigin}
    >
      <Show when={session()} keyed>
        <AutoJoinGrid
          active={props.open}
          anchors={props.anchors}
          initial={props.initial}
          onSave={props.onSave}
          showDialogCancel
        />
      </Show>
    </Modal>
  )
}

export function AutoJoinGrid(props: {
  active: boolean
  anchors: Anchor[]
  initial: string[]
  onSave: (ids: string[]) => void
  showDialogCancel?: boolean
  onSavedNotice?: (count: number) => void
}) {
  const [selected, setSelected] = createSignal<string[]>([...props.initial])
  const [filter, setFilter] = createSignal('')
  const [tab, setTab] = createSignal<FilterTab>('all')
  let items: HTMLDivElement | undefined
  createViewMotion(
    () => ['all', 'live', 'selected'].indexOf(tab()),
    () => items,
  )
  const [limit, setLimit] = createSignal(60)
  const [savedFeedback, setSavedFeedback] = createSignal(false)

  createEffect(
    () => props.initial.join(','),
    () => {
      setSelected([...props.initial])
    },
  )

  const selectedSet = createMemo(() => new Set(selected()))
  const liveCount = createMemo(() => props.anchors.filter(anchor => anchor.live === true).length)
  const sortedAnchors = createMemo(() =>
    [...props.anchors].sort((a, b) => Number(b.live === true) - Number(a.live === true)),
  )

  const query = createMemo(() => anchorQuery(filter()).toLowerCase())
  const matches = createMemo(() => {
    const q = query()
    const currentTab = tab()
    const currentSelected = selectedSet()
    return sortedAnchors().filter(anchor => {
      if (currentTab === 'live' && anchor.live !== true) return false
      if (currentTab === 'selected' && !currentSelected.has(anchor.id)) return false
      if (!q) return true
      return anchorQuery(anchor.name).toLowerCase().includes(q)
        || anchorQuery(anchor.title).toLowerCase().includes(q)
        || anchor.id.includes(q)
    })
  })
  const visible = createMemo(() => matches().slice(0, limit()))
  const visibleSet = createMemo(() => new Set(visible().map(anchor => anchor.id)))
  const visibleSelected = createMemo(() => {
    const currentSet = visibleSet()
    return selected().filter(id => currentSet.has(id))
  })

  useAnchorAvatars(visible, () => props.active)

  function selectAllLive() {
    const liveIds = props.anchors.filter(anchor => anchor.live === true).map(anchor => anchor.id)
    if (!liveIds.length) return
    setSelected(previous => [...new Set([...previous, ...liveIds])])
  }

  function handleSave() {
    const next = selected()
    props.onSave(next)
    if (!props.showDialogCancel) {
      setSavedFeedback(true)
      props.onSavedNotice?.(next.length)
      window.setTimeout(() => setSavedFeedback(false), 1800)
    }
  }

  return (
    <div class="autojoin-body">
      <p class="autojoin-desc">
        勾选开播时自动加入观看台的主播。初始默认全不勾选，满员仅轮换最早自动加入的房间，手动添加的始终保留。
      </p>

      <div class="autojoin-toolbar">
        <label class="autojoin-search">
          <span class="sr-only">筛选关注主播</span>
          <Search size={14} class="autojoin-search-icon" aria-hidden="true" />
          <input
            value={filter()}
            placeholder="搜索关注主播名、直播间标题或房号"
            onInput={event => {
              setFilter(event.currentTarget.value)
              setLimit(60)
            }}
          />
        </label>

        <div class="autojoin-filter-bar">
          <div class="autojoin-tabs" role="tablist" aria-label="筛选关注列表">
            <button
              type="button"
              role="tab"
              aria-selected={tab() === 'all' ? 'true' : 'false'}
              class={['autojoin-tab', { 'is-active': tab() === 'all' }]}
              onClick={() => { setTab('all'); setLimit(60) }}
            >
              全部 <em>{props.anchors.length}</em>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab() === 'live' ? 'true' : 'false'}
              class={['autojoin-tab', { 'is-active': tab() === 'live' }]}
              onClick={() => { setTab('live'); setLimit(60) }}
            >
              直播中 <em>{liveCount()}</em>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab() === 'selected' ? 'true' : 'false'}
              class={['autojoin-tab', { 'is-active': tab() === 'selected' }]}
              onClick={() => { setTab('selected'); setLimit(60) }}
            >
              已勾选 <em>{selected().length}</em>
            </button>
          </div>
          <div class="autojoin-bulk-actions">
            <Show when={liveCount() > 0}>
              <button type="button" class="quiet-button compact-btn" onClick={selectAllLive}>
                全选直播中
              </button>
            </Show>
            <Show when={selected().length > 0}>
              <button type="button" class="quiet-button compact-btn" onClick={() => setSelected([])}>
                清空
              </button>
            </Show>
          </div>
        </div>
      </div>

      <CheckboxGroup
        class="autojoin-list autojoin-grid"
        aria-label="关注主播"
        value={visibleSelected()}
        onValueChange={nextVisible => {
          const currentSet = visibleSet()
          setSelected(previous => {
            const hiddenSelected = previous.filter(id => !currentSet.has(id))
            return [...hiddenSelected, ...nextVisible]
          })
        }}
      >
        <div ref={el => { items = el }} class="autojoin-items">
          <For each={visible()} keyed={anchor => anchor.id}>
            {anchor => {
              const isChecked = createMemo(() => selectedSet().has(anchor().id))
              return (
                <label class={['autojoin-card', { 'is-selected': isChecked() }]} data-testid="autojoin-item">
                  <span class="autojoin-card-left">
                    <AnchorAvatar
                      roomId={anchor().id}
                      name={anchor().name}
                      avatar={anchor().avatar}
                      live={anchor().live}
                      size={36}
                    />
                    <span class="autojoin-card-info">
                      <span class="autojoin-card-name-row">
                        <strong class="autojoin-card-name">{anchor().name}</strong>
                        <span
                          class={[
                            'anchor-live-pill',
                            { 'is-live': anchor().live === true, 'is-unknown': anchor().live === null },
                          ]}
                        >
                          {anchor().live === null ? '状态未知' : anchor().live ? '直播中' : '未开播'}
                        </span>
                      </span>
                      <span class="autojoin-card-subrow">
                        <small class="autojoin-card-id">房号 {anchor().id}</small>
                        <Show when={anchor().title}>
                          {title => <small class="autojoin-card-title">{title()}</small>}
                        </Show>
                      </span>
                    </span>
                  </span>
                  <Checkbox
                    value={anchor().id}
                    aria-label={anchor().name}
                    class="autojoin-switch"
                  >
                    <span class="autojoin-switch-thumb" aria-hidden="true">
                      <Show when={isChecked()}>
                        <Check size={10} strokeWidth={3} />
                      </Show>
                    </span>
                  </Checkbox>
                </label>
              )
            }}
          </For>
          <Show when={matches().length === 0}>
            <p class="empty-inline autojoin-grid-full">
              {tab() === 'live'
                ? '当前没有正在开播的关注主播'
                : tab() === 'selected'
                  ? '还没有勾选自动加入的主播'
                  : '没有匹配的关注主播'}
            </p>
          </Show>
          <Show when={matches().length > limit()}>
            <button
              class="quiet-button autojoin-more-btn autojoin-grid-full"
              type="button"
              onClick={() => setLimit(value => value + 60)}
            >
              显示更多关注（剩余 {matches().length - limit()} 位）
            </button>
          </Show>
        </div>
      </CheckboxGroup>

      <div class="dialog-actions autojoin-footer">
        <span class="selected-count">
          已选 <strong>{selected().length}</strong> 位
          <Show when={savedFeedback()}>
            <em class="autojoin-saved-hint"> · 已保存</em>
          </Show>
        </span>
        <div class="autojoin-footer-buttons">
          <Show when={props.showDialogCancel}>
            <DialogClose class="quiet-button">取消</DialogClose>
          </Show>
          <button class="add-button" type="button" onClick={handleSave}>
            确认自动加入名单
          </button>
        </div>
      </div>
    </div>
  )
}
