import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { createViewMotion } from './view-motion.ts'
import { AnchorAvatar, readCachedAvatar } from './AnchorAvatar.tsx'
import { canReplaceHighlightUids, highlightLimitNotice, maxHighlightUids, parseHighlightUidInput, type RoomLabel } from './danmaku-setup.ts'
import { MessageSquare, Plus, Star } from './icons.tsx'
import type { UidBank } from './use-uid-bank.ts'

const pageSize = 8

export function UidWatchList(props: {
  bank: UidBank
  uids: string[]
  labels: ReadonlyMap<string, RoomLabel>
  active: boolean
  onChange: (uids: string[]) => void
}) {
  const [draft, setDraft] = createSignal('')
  const [message, setMessage] = createSignal<{ text: string; list?: string }>({ text: '' })
  const setNotice = (text: string, list?: string) => setMessage({ text, list })
  const [editing, setEditing] = createSignal(false)
  const [removed, setRemoved] = createSignal<{ uid: string; name: string; index: number }>()
  const [limit, setLimit] = createSignal(pageSize)
  const key = createMemo(() => props.uids.join(','))
  const notice = () => message().list === undefined || message().list === key() ? message().text : ''
  const undoable = createMemo(() => {
    const item = removed()
    return item && !props.uids.includes(item.uid) ? item : undefined
  })
  const shown = createMemo(() => props.uids.slice(0, limit()))
  const hosts = createMemo(() => new Map([...props.labels.values()].filter(room => room.ownerUid)
    .map(room => [room.ownerUid, room])))
  let root!: HTMLDivElement
  let editor: HTMLTextAreaElement | undefined
  createViewMotion(() => Number(editing()), () => root, 'Y')
  let initial = ''

  function reset() {
    setDraft('')
    setNotice('')
    setRemoved(undefined)
    setEditing(false)
  }

  createEffect(() => props.bank.owner(), () => {
    reset()
    setLimit(pageSize)
  })

  // Only page through local session records. A public lookup requires a click
  // on the corresponding UID and is cancelled when the list closes.
  let active: AbortController | undefined
  createEffect(() => props.active && !editing() && props.bank.owner(), owner => {
    if (!owner) return
    active = new AbortController()
    return () => { active?.abort(); active = undefined }
  })
  const visibleKey = createMemo(() => props.active ? shown().join(',') : '')
  createEffect(() => [props.bank.owner(), visibleKey()] as const, ([owner, visible]) => {
    if (!owner || !visible) return
    const controller = new AbortController()
    const queue = visible.split(',').reverse()
    const run = async () => {
      while (!controller.signal.aborted && queue.length) {
        await props.bank.identify(queue.shift()!, controller.signal)
      }
    }
    void run()
    void run()
    return () => controller.abort()
  })

  function edit() {
    reset()
    initial = key()
    setEditing(true)
    setDraft(props.uids.join('\n'))
    editor?.focus()
  }

  function submit() {
    if (!editing() && !draft().trim()) return
    if (editing() && initial !== key()) {
      setNotice('名单已在其他位置更新，请取消后重新编辑。')
      return
    }
    const { uids, invalid } = parseHighlightUidInput(draft())
    if ((editing() && invalid.length) || (draft().trim() && !uids.length)) {
      setNotice('无效 UID，请输入 1–20 位正整数。')
      return
    }
    const next = editing() ? uids : [...new Set([...props.uids, ...uids])]
    if (!canReplaceHighlightUids(props.uids, next)) {
      setNotice(highlightLimitNotice)
      return
    }
    const unchanged = next.join(',') === key()
    const adding = !editing()
    const added = next.length - props.uids.length
    if (!unchanged) props.onChange(next)
    reset()
    const status = !adding ? `盯防名单已更新，共 ${next.length} 人。`
      : unchanged ? 'UID 已在盯防名单中。' : `已加入盯防 ${added} 人，共 ${next.length} 人。`
    setNotice(status + (invalid.length ? '已忽略无效 UID：' + invalid.slice(0, 3).join('、') : ''), next.join(','))
  }

  function undo() {
    const item = removed()
    if (!item) return
    if (!props.uids.includes(item.uid)) {
      const next = [...props.uids]
      next.splice(item.index, 0, item.uid)
      if (!canReplaceHighlightUids(props.uids, next)) {
        setNotice(highlightLimitNotice)
        return
      }
      props.onChange(next)
    }
    setNotice('')
    setRemoved(undefined)
  }

  return (
    <div ref={root} class="danmaku-uid-editor">
      <div class="danmaku-uid-editor-head">
        <strong><Star size={13} filled aria-hidden="true" />指定 UID 高亮</strong>
        <span class="danmaku-uid-count">全局 · {props.uids.length} 人</span>
      </div>
      <Show when={editing()}><span>批量编辑 · 每行一个，保存后替换名单</span></Show>
      <div class={['uid-watch-entry', { 'is-editing': editing() }]}>
        <textarea
          ref={el => { editor = el }}
          aria-label="指定高亮 UID"
          rows={editing() ? 4 : 1}
          value={draft()}
          placeholder="粘贴 UID，支持批量添加"
          onInput={e => { setDraft(e.currentTarget.value); setNotice('') }}
          onKeyDown={e => {
            if (e.isComposing) return
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !editing() && !e.shiftKey)) {
              e.preventDefault()
              submit()
            } else if (e.key === 'Escape' && editing()) {
              e.preventDefault()
              reset()
            }
          }}
        />
        <Show when={!editing()}>
          <button type="button" class="quiet-button" aria-label="添加高亮 UID" disabled={!draft().trim()} onClick={submit}>
            <Plus size={12} aria-hidden="true" />添加
          </button>
        </Show>
      </div>
      <Show when={editing()} fallback={<div class="danmaku-uid-editor-head">
        <span>焦点房间的进房也会提醒</span>
        <button type="button" class="uid-watch-action" disabled={!!draft().trim()} onClick={edit}>批量编辑</button>
      </div>}>
        <div class="danmaku-uid-actions">
          <button type="button" class="uid-watch-action" onClick={() => setDraft('')}>清空</button>
          <button type="button" class="quiet-button" onClick={reset}>取消</button>
          <button type="button" class="quiet-button" onClick={submit}>应用 UID 高亮</button>
        </div>
      </Show>
      <Show when={notice() || props.uids.length > maxHighlightUids}>
        <p class="danmaku-uid-notice" role="status">{notice() || highlightLimitNotice}</p>
      </Show>
      <Show when={!editing() && props.uids.length > 0}>
        <ul class="uid-watch-list" aria-label="全局高亮名单">
          <For each={shown()} keyed={uid => uid}>
            {uid => {
              const profile = createMemo(() => props.bank.profiles().get(uid()))
              const host = createMemo(() => hosts().get(uid()))
              createEffect(() => {
                const room = host()
                return room && { uid: uid(), name: room.name, avatar: readCachedAvatar(room.id) }
              }, room => {
                if (room) props.bank.rememberHost(room.uid, room.name, room.avatar)
              })
              const name = () => props.bank.displayName(uid(), props.labels) || '暂无昵称'
              const local = () => props.bank.checks().get(uid())
              const external = () => props.bank.publicChecks().get(uid())
              const status = () => {
                switch (external()) {
                  case 'loading': return '正在核对公开资料…'
                  case 'limited': return '查询频繁，请稍后重试'
                  case 'failed': return '公开资料查询失败'
                  case 'empty': return '暂无公开主播资料'
                }
                switch (local()) {
                  case 'loading': return '正在查询会话…'
                  case 'failed': return '会话查询失败'
                  case 'empty': return '本次会话暂无轨迹'
                  case 'unnamed': return '会话记录无昵称'
                }
              }
              const recent = () => props.bank.recent().has(uid())
              const [failed, setFailed] = createSignal('')
              const avatar = () => profile()?.avatar
              return (
                <li data-uid={uid()} data-recent={recent() || undefined}>
                  <Show when={host()} fallback={
                    <span class="uid-watch-avatar" aria-hidden="true">
                      <Show when={avatar() && avatar() !== failed()} fallback={profile()?.name ? Array.from(name())[0] : '?'}>
                        <img src={avatar()} alt="" referrerpolicy="no-referrer" onError={e => setFailed(e.currentTarget.getAttribute('src') ?? '')} />
                      </Show>
                    </span>
                  }>
                    {room => <AnchorAvatar name={name()} roomId={room().id} avatar={avatar()} size={27} />}
                  </Show>
                  <div class="uid-watch-person">
                    <div><strong title={name()}>{name()}</strong>
                      <Show when={recent()} fallback={<Show when={host()}><small>主播</small></Show>}>
                        <small class="uid-watch-recent"><MessageSquare size={12} aria-hidden="true" />刚刚发言</small>
                      </Show>
                    </div>
                    <code>UID {uid()}</code>
                    <Show when={!profile()?.name && !host()?.name}>
                      <div class="uid-name-check">
                        <span role="status">{status()}</span>
                        <Show when={local() === 'failed' && external() !== 'loading'}>
                          <button type="button" class="uid-watch-action"
                            onClick={() => active && void props.bank.identify(uid(), active.signal, true)}>重查会话</button>
                        </Show>
                        <button type="button" class="uid-watch-action"
                          disabled={external() === 'loading'}
                          title="只向 B 站查询此 UID 的公开主播资料"
                          aria-label={`向 B 站核对 UID ${uid()} 的公开昵称`}
                          onClick={() => active && void props.bank.verifyPublicName(uid(), active.signal)}>
                          {external() && external() !== 'loading' ? '重试公开查询' : '核对公开昵称'}
                        </button>
                      </div>
                    </Show>
                  </div>
                  <button type="button" class="uid-watch-action" aria-label={`移除 ${name()} UID ${uid()}`}
                    onClick={() => {
                      setNotice('')
                      setRemoved({ uid: uid(), name: name(), index: props.uids.indexOf(uid()) })
                      props.onChange(props.uids.filter(item => item !== uid()))
                    }}>移除</button>
                </li>
              )
            }}
          </For>
        </ul>
        <Show when={props.uids.length > limit()}>
          <button type="button" class="uid-watch-action" onClick={() => setLimit(n => n + pageSize)}>显示更多（剩余 {props.uids.length - limit()} 人）</button>
        </Show>
      </Show>
      <Show when={undoable()}>
        {item => <div class="uid-watch-undo"><span role="status">已移除 {item().name} · {item().uid}</span>
          <button type="button" class="uid-watch-action" onClick={undo}>撤销</button>
        </div>}
      </Show>
    </div>
  )
}
