import { createEffect, createMemo, createSignal, For, Show, type Accessor } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { AnchorAvatar } from './AnchorAvatar.tsx'
import type { RoomLabels } from './DanmakuFlow.tsx'
import type { Room } from './RoomTile.tsx'
import { Check, ChevronRight, Focus, Layers, Link2, Minus, Plus } from './icons.tsx'
import { maxLiveRooms } from './live-danmaku.ts'
import { changeMembers, eligibleMembers, sameGroup, type CollaborationDraft, type MemberChange } from './collaboration.ts'
import { attachCollaborationDrag, type DragPreview } from './collaboration-drag.ts'
import { createPanelPresence } from './panel-presence.ts'
import { createViewMotion } from './view-motion.ts'
import { transitionAvatars } from './collaboration-motion.ts'

export function CollaborationGroups(props: {
  sources: readonly Room[]
  rooms: RoomLabels
  groups: readonly (readonly string[])[]
  identity?: string
  active: boolean
  focusId?: string
  dualFocus: boolean
  overlay: boolean
  onChange: (original: readonly string[] | null, members: string[] | null) => void
  sourcesShortcut: string
  onOpenSources: (opener: HTMLButtonElement) => void
  renderRoom: (room: Accessor<Room>) => JSX.Element
}) {
  let root!: HTMLDivElement
  const [draft, setDraft] = createSignal<CollaborationDraft | null>(null)
  const [confirming, setConfirming] = createSignal(false)
  const [expanded, setExpanded] = createSignal('')
  const [note, setNote] = createSignal('')
  const [preview, setPreview] = createSignal<DragPreview | undefined>(undefined)
  // The list, editor and confirmation share one slot. Keep the existing
  // portrait motion and only animate a view change, not each membership edit.
  createViewMotion(() => !draft() ? 0 : confirming() ? 2 : 1, () => root)
  const original = () => draft()?.original ?? null
  const groups = createMemo(() => props.identity ? props.groups : [])
  const grouped = createMemo(() => new Set(groups().flat()))
  const singles = createMemo(() => props.sources.filter(room => !room.bili || !grouped().has(room.bili.id)))
  const eligible = createMemo(() => eligibleMembers(props.rooms.keys(), groups(), original()))
  const members = createMemo(() => draft()?.members.filter(id => eligible().includes(id)) ?? [])
  const candidates = createMemo(() => eligible().filter(id => !members().includes(id)))
  const canCreate = () => eligible().length >= 2 && groups().length < maxLiveRooms
  const full = () => members().length >= maxLiveRooms
  const canSave = () => members().length >= 2 && members().length <= maxLiveRooms && (!!original() || canCreate())
  const name = (id: string) => props.rooms.get(id)?.name ?? `未接入 #${id}`
  const fullName = (id: string) => props.rooms.has(id) ? `${name(id)} #${id}` : name(id)
  const ambiguous = (id: string) => props.rooms.has(id) && [...props.rooms.keys()].some(other => other !== id && name(other) === name(id))
  const focusIn = (ids: readonly string[]) => ids.find(id => id === props.focusId)
  const focusFirst = (ids: readonly string[]) => {
    const focus = focusIn(ids)
    return focus ? [focus, ...ids.filter(id => id !== focus)] : ids
  }
  const playbackHint = () => !props.overlay ? '滚动弹幕已关闭。'
    : props.dualFocus ? '双焦点下各房弹幕分开显示。' : '同组弹幕合并到焦点房。'

  createEffect(() => props.identity, () => {
    setDraft(null)
    setConfirming(false)
    setExpanded('')
  })
  // A room may leave and rejoin during selection. Never resurrect a stale pick.
  createEffect(() => [eligible(), groups(), original()] as const, ([available, saved, base]) => {
    if (base && !saved.some(group => sameGroup(group, base))) {
      setDraft(null)
      setConfirming(false)
      return
    }
    setDraft(previous => {
      if (!previous) return previous
      const ids = !base && available.length < 2 ? [] : previous.members.filter(id => available.includes(id))
      return ids.length === previous.members.length ? previous : { ...previous, members: ids }
    })
  })
  createEffect(() => props.active && original() && !confirming() ? eligible().join(',') : null, liveIds => {
    if (liveIds) return attachCollaborationDrag(root, setPreview, moveMember, () => !full())
  })

  function edit(group: readonly string[] | null) {
    if (!group && !canCreate()) return
    transitionAvatars(root, () => {
      setDraft({ original: group, members: group ? [...group] : [] })
      setExpanded('')
      setNote('')
    }, group ? '[data-tray] button' : '[role=checkbox]')
  }

  function close(save = false) {
    const base = original()
    const result = confirming() ? null : members()
    if (save && result && !canSave()) return
    const target = save ? result : base
    transitionAvatars(root, () => {
      if (save) props.onChange(base, result)
      setDraft(null)
      setConfirming(false)
    }, target ? `[data-group="${target.join(',')}"]` : '[data-new]:enabled, [data-sources]')
  }

  function confirm(value: boolean) {
    transitionAvatars(root, () => setConfirming(value), value ? '[data-back]' : '[data-dissolve]')
  }

  function moveMember(change: MemberChange) {
    if (!eligible().includes(change.id)) return
    const next = changeMembers(members(), change)
    const message = change.kind === 'replace' ? `${name(change.target)} 换为 ${name(change.id)}`
      : `${name(change.id)}${change.kind === 'add' ? '已加入' : '已移出'}`
    const selector = original() ? `[data-drag-member="${change.id}"]` : ''
    transitionAvatars(root, () => {
      setDraft({ original: original(), members: next })
      setNote(`${message}，保存后生效。`)
    }, selector)
  }

  function hint() {
    const drag = preview()
    if (drag) {
      const who = name(drag.id)
      if (drag.change?.kind === 'replace') return `松开，用${who}替换${name(drag.change.target)}`
      if (drag.change) return `松开，将${who}${drag.fromGroup ? '移出' : '加入'}联动`
      if (!drag.fromGroup && full()) return '联动已满，拖到头像上替换。'
      return drag.fromGroup ? '拖到下方移出联动，直播继续播放。' : '拖到空位加入，拖到头像上替换。'
    }
    if (members().length < 2) {
      if (original()) return '至少需要 2 人才能保存，也可以解散联动。'
      if (!canCreate()) return '请先接入至少两个可联动的 B 站直播间。'
      return members().length ? '再选 1 位主播即可创建联动。' : '至少选择 2 位主播。'
    }
    if (!original()) return `同组只听一路。${playbackHint()}`
    if (full()) return `已满 ${maxLiveRooms} 人，先移出一人或拖到头像上替换。`
    return note() || '点减号或拖出移除，点选或拖入添加。'
  }

  function Face(p: { id: string; size: number; remove?: boolean }) {
    return (
      <span class="collab-face" data-face={p.id} data-focus={props.focusId === p.id || undefined}
        data-replace={p.remove ? p.id : undefined} style={{ '--aura': props.rooms.get(p.id)?.color }}>
        <AnchorAvatar roomId={p.id} name={name(p.id)} size={p.size} />
        <Show when={p.remove}><span class="collab-minus"><Minus size={13} aria-hidden="true" /></span></Show>
      </span>
    )
  }

  function Stack(p: { ids: readonly string[] }) {
    const shown = createMemo(() => focusFirst(p.ids).slice(0, p.ids.length > 4 ? 3 : 4))
    return (
      <span class="collab-stack" data-many={p.ids.length >= 4 || undefined} aria-hidden="true">
        <For each={shown()}>{id => <Face id={id} size={p.ids.length >= 4 ? 36 : 48} />}</For>
        <Show when={p.ids.length > 4}><span class="collab-more">+{p.ids.length - 3}</span></Show>
      </span>
    )
  }

  function Group(p: { ids: readonly string[] }) {
    const key = () => p.ids.join(',')
    const description = () => p.ids.map(fullName).join('、')
    const live = createMemo(() => props.sources.filter(room => room.bili && p.ids.includes(room.bili.id)))
    const open = () => expanded() === key()
    const membersPanel = createPanelPresence(open)
    return (
      <div role="listitem" class="collab-group">
        <div class="collab-glass collab-line">
          <button type="button" data-group={key()} onClick={() => edit(p.ids)} data-agent-hidden=""
            aria-label={`编辑 ${p.ids.length} 人联动，${description()}${focusIn(p.ids) ? '，焦点 ' + fullName(focusIn(p.ids)!) : ''}`}
            title={`编辑联动 · ${description()}`}>
            <Stack ids={p.ids} />
            <span class="collab-info">
              <strong>{p.ids.length} 人联动</strong>
              <span>{p.ids.length > 3 ? `${focusFirst(p.ids).slice(0, 2).map(name).join('、')}等 ${p.ids.length} 人` : p.ids.map(name).join('、')}</span>
              <Show when={focusIn(p.ids)}>
                {id => <span class="collab-focus"><Focus size={12} aria-hidden="true" /> 焦点 · {name(id())}</span>}
              </Show>
            </span>
          </button>
          <Show when={live().length}>
            <button class="collab-tools" type="button" aria-expanded={open() ? 'true' : 'false'}
              aria-label={`成员操作 ${description()}`} title="展开成员，聚焦、进入工坊或置顶"
              onClick={() => setExpanded(open() ? '' : key())}>
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </Show>
        </div>
        <Show when={membersPanel.shown()}>
          <div class="collab-members" data-dd-panel={membersPanel.phase()} inert={membersPanel.leaving()}>
            <For each={live()} keyed={room => room.id}>{room => props.renderRoom(room)}</For>
          </div>
        </Show>
      </div>
    )
  }

  function Home() {
    return (
      <>
        <div class="collab-head">
          <strong>当前在播</strong><span>{props.sources.length} 路</span>
          <Show when={props.identity && (!groups().length || canCreate())}>
            <button type="button" data-new="" data-agent-hidden="" disabled={!canCreate()}
              title={canCreate() ? '选择直播间组成联动' : '请先接入至少两个 B 站直播间'}
              onClick={() => edit(null)}><Link2 size={14} aria-hidden="true" />新建联动</button>
          </Show>
          <button type="button" data-sources="" data-testid="sidebar-open-sources-btn" aria-label="来源面板"
            title={`打开直播来源面板（${props.sourcesShortcut}）`} onClick={event => props.onOpenSources(event.currentTarget)}>
            <Layers size={13} aria-hidden="true" />来源面板
          </button>
        </div>
        <div class="sidebar-zone-scroll">
          <Show when={groups().length}>
            <div class="collab-groups" role="list" aria-label="已联动组">
              <For each={groups()} keyed={group => group.join(',')}>{group => <Group ids={group()} />}</For>
            </div>
          </Show>
          <Show when={!props.sources.length}>
            <p class="sidebar-empty-hint">还没有添加直播来源，可点击上方按钮快速填满观看墙。</p>
          </Show>
          <For each={singles()} keyed={room => room.id}>{room => props.renderRoom(room)}</For>
          <Show when={groups().length}>
            <p class="collab-hint">点头像组编辑，点画面切换焦点。<br />同组只听一路。{playbackHint()}</p>
          </Show>
        </div>
      </>
    )
  }

  function Choices() {
    return (
      <div class="collab-choices" role="group" aria-label={original() ? '可加入的主播' : '选择联动成员'}>
        <For each={original() ? candidates() : eligible()}>
          {id => {
            const checked = () => members().includes(id)
            return (
              <button type="button" class="collab-choice" role={original() ? 'button' : 'checkbox'}
                aria-label={`${original() ? full() ? '拖动替换 ' : '加入 ' : ''}${fullName(id)}`}
                title={full() ? '请先移出一位成员，或拖到头像上替换' : fullName(id)}
                aria-disabled={original() && full() ? 'true' : undefined}
                aria-checked={original() ? undefined : checked() ? 'true' : 'false'} data-drag-member={original() ? id : undefined}
                disabled={!original() && !canCreate()}
                onClick={() => {
                  if (original() && full()) return
                  moveMember({ kind: checked() ? 'remove' : 'add', id })
                }}>
                <Face id={id} size={34} />
                <span class="collab-label">{name(id)}
                  <Show when={ambiguous(id)}><span>#{id}</span></Show>
                </span>
                <Show when={props.focusId === id}><span class="collab-tag">焦点</span></Show>
                <Show when={original()} fallback={
                  <span class="collab-check"><Show when={checked()}><Check size={12} strokeWidth={3} aria-hidden="true" /></Show></span>
                }>
                  <Show when={!full()} fallback={<span class="collab-tag">拖动替换</span>}>
                    <span class="collab-plus"><Plus size={15} aria-hidden="true" /></span>
                  </Show>
                </Show>
              </button>
            )
          }}
        </For>
      </div>
    )
  }

  function Editor() {
    const hasSlot = () => candidates().length > 0 && members().length < maxLiveRooms
    const replacement = () => {
      const change = preview()?.change
      return change?.kind === 'replace' ? change.target : undefined
    }
    return (
      <>
        <div class="collab-head">
          <strong>{original() ? '编辑联动' : '新建联动'}</strong>
          <span role="status">{original() ? `${members().length} 人` : `已选 ${members().length} 人`}
            <Show when={original() && focusIn(members())}>{id => ` · 焦点 ${name(id())}`}</Show>
          </span>
          <Show when={original()} fallback={
            <button type="button" disabled={!members().length} onClick={() => setDraft({ original: null, members: [] })}>清空</button>
          }>
            <button type="button" data-dissolve="" onClick={() => confirm(true)}>解散联动</button>
          </Show>
        </div>
        <Show when={original()} fallback={<Choices />}>
          <div role="group" aria-label="联动成员" class="collab-glass collab-tray" data-tray=""
            data-many={members().length + Number(hasSlot()) > 4 || undefined}
            data-target={preview()?.change?.kind === 'add' || undefined}>
            <For each={members()}>
              {id => (
                <button type="button" data-drag-member={id} data-target={replacement() === id || undefined}
                  aria-label={`移出 ${fullName(id)}`} title={`将 ${fullName(id)} 移出联动，继续播放`}
                  onClick={() => moveMember({ kind: 'remove', id })}>
                  <Face id={id} size={46} remove />
                  <span class="collab-label">{name(id)}<Show when={ambiguous(id)}><span>#{id}</span></Show></span>
                </button>
              )}
            </For>
            <Show when={hasSlot()}>
              <button type="button" class="collab-slot" aria-label="添加成员" onClick={() => {
                setNote('点选下方主播加入，也可以拖入上方。')
                root.querySelector<HTMLButtonElement>('[data-pool] button')?.focus()
              }}>
                <span><Plus size={19} aria-hidden="true" /></span>加入
              </button>
            </Show>
          </div>
        </Show>
        <p class="collab-hint" role="status" data-active={!!preview() || undefined}>{hint()}</p>
        <Show when={original()}>
          <div class="collab-pool" data-pool="" data-target={preview()?.change?.kind === 'remove' || undefined}>
            <div class="collab-head"><strong>可加入</strong><span>{candidates().length} 人</span></div>
            <Show when={candidates().length} fallback={<p class="collab-hint">拖到这里移出联动</p>}><Choices /></Show>
          </div>
        </Show>
        <div class="collab-actions">
          <button type="button" onClick={() => close()}>取消</button>
          <button type="button" disabled={!canSave()} onClick={() => close(true)}>
            {original() ? '保存修改' : `创建联动${members().length ? `（${members().length} 人）` : ''}`}
          </button>
        </div>
      </>
    )
  }

  return (
    <div ref={root} class="sidebar-zone is-hero-zone room-list collaboration" data-editing={!!draft() || undefined}
      data-agent-hidden={draft() ? '' : undefined}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !draft() || event.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        if (confirming()) confirm(false)
        else close()
      }}>
      <Show when={draft()} fallback={<Home />}>
        <Show when={confirming()} fallback={<Editor />}>
          <div class="collab-confirm">
            <Stack ids={original()!} />
            <span>{original()!.map(fullName).join('、')}</span>
            <strong>解散这组联动？</strong>
            <p>所有直播间都会继续播放。</p>
          </div>
          <div class="collab-actions">
            <button type="button" data-back="" aria-label="取消解散" onClick={() => confirm(false)}>取消</button>
            <button type="button" aria-label="确认解散" onClick={() => close(true)}>解散联动</button>
          </div>
        </Show>
      </Show>
    </div>
  )
}
