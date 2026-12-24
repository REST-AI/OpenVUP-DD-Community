import { ChoiceSelect, roomChoice } from './ChoiceSelect.tsx'
import { createMemo, createSignal, For, Show } from 'solid-js'
import type { DialogFinalFocus } from '@ui-sdk/solid/dialog'
import { copyText } from './clipboard.ts'
import type { RoomLabels } from './DanmakuFlow.tsx'
import type { DanmakuSetup } from './danmaku-setup.ts'
import { Check, Copy } from './icons.tsx'
import { superChatPrice, type SuperChat } from './live-danmaku.ts'
import { Modal } from './Modal.tsx'

const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const groupScope = 'collaboration-group'

export function SuperChatPanel(props: {
  open: boolean
  messages: readonly SuperChat[]
  labels: RoomLabels
  roomId?: string
  roomGroup?: ReadonlySet<string>
  settings?: DanmakuSetup
  onClose: () => void
  finalFocus?: DialogFinalFocus
}) {
  return (
    <Modal
      open={props.open}
      onDismiss={() => props.onClose()}
      title="醒目留言"
      closeLabel="关闭醒目留言"
      className="superchat-panel"
      finalFocus={props.finalFocus}
    >
      <Show when={props.open}>
        <SuperChatBody messages={props.messages} labels={props.labels} roomId={props.roomId} roomGroup={props.roomGroup} />
      </Show>
    </Modal>
  )
}

function SuperChatBody(props: {
  messages: readonly SuperChat[]
  labels: RoomLabels
  roomId?: string
  roomGroup?: ReadonlySet<string>
}) {
  const [selected, select] = createSignal<string>()
  const [copiedKey, setCopiedKey] = createSignal('')

  const filter = createMemo(() => {
    const value = selected() ?? (props.roomGroup ? groupScope : props.roomId ?? '')
    return (value === groupScope ? props.roomGroup : props.labels.has(value)) ? value : ''
  })
  const scopes = createMemo(() => [
    { value: '', label: '全部观看房间', pinned: true },
    ...(props.roomGroup ? [{ value: groupScope, label: '当前联动组' }] : []),
    ...[...props.labels.values()].map(roomChoice),
  ])
  const visible = createMemo(() =>
    props.messages.filter(message => props.labels.has(message.roomId) && (
      filter() === groupScope ? props.roomGroup?.has(message.roomId) : !filter() || message.roomId === filter()
    )),
  )

  async function handleCopy(key: string, value: string) {
    if (await copyText(value)) {
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(prev => (prev === key ? '' : prev)), 1500)
    }
  }

  return (
    <>
      <ChoiceSelect
        label="查看范围"
        kind="room"
        ariaLabel="醒目留言范围"
        value={filter()}
        options={scopes()}
        onChange={value => select(value)}
      />
      <Show when={visible().length === 0}>
        <p role="status">暂未收到醒目留言</p>
      </Show>
      <ol class="superchat-list" aria-label="已收到的醒目留言">
        <For each={visible()} keyed={message => message.id}>
          {message => {
            const room = createMemo(() => props.labels.get(message().roomId))
            const tier = createMemo(() =>
              message().amount >= 500 ? 'tier-high' : message().amount >= 100 ? 'tier-mid' : 'tier-base',
            )
            const textCopyKey = () => `sc-text:${message().id}`
            const uidCopyKey = () => `sc-uid:${message().id}`
            return (
              <li class={tier()}>
                <div class="superchat-meta">
                  <strong class="dd-room-label" style={{ '--dd-room-color': room()?.color }}>{room()?.name}</strong>
                  <Show when={message().sender}>
                    {sender => <em class="superchat-sender">{sender()}</em>}
                  </Show>
                  <Show when={message().senderUid}>
                    {uid => (
                      <button
                        type="button"
                        class={['danmaku-inline-btn', { 'is-copied': copiedKey() === uidCopyKey() }]}
                        title={`复制 UID ${uid()}`}
                        onClick={() => void handleCopy(uidCopyKey(), uid())}
                      >
                        <Show when={copiedKey() === uidCopyKey()} fallback={<Copy size={10} aria-hidden="true" />}>
                          <Check size={10} aria-hidden="true" />
                        </Show>
                        <span>{copiedKey() === uidCopyKey() ? '已复制 UID' : `UID ${uid()}`}</span>
                      </button>
                    )}
                  </Show>
                  <span>{superChatPrice(message().amount)}</span>
                  <time datetime={new Date(message().occurredAt).toISOString()}>
                    {timeFormat.format(message().occurredAt)}
                  </time>
                </div>
                <div class="superchat-body-row">
                  <p>{message().text}</p>
                  <button
                    type="button"
                    class={['danmaku-inline-btn', { 'is-copied': copiedKey() === textCopyKey() }]}
                    aria-label={`复制醒目留言：${message().text}`}
                    onClick={() => void handleCopy(textCopyKey(), message().text)}
                  >
                    <Show when={copiedKey() === textCopyKey()} fallback={<Copy size={10} aria-hidden="true" />}>
                      <Check size={10} aria-hidden="true" />
                    </Show>
                    <span>{copiedKey() === textCopyKey() ? '已复制' : '复制'}</span>
                  </button>
                </div>
              </li>
            )
          }}
        </For>
      </ol>
    </>
  )
}
