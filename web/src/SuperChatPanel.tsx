import { createDialogSession } from './panel-presence.ts'
import { ChoiceSelect, roomChoice } from './ChoiceSelect.tsx'
import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import type { DialogFinalFocus } from '@ui-sdk/solid/dialog'
import { copyText } from './clipboard.ts'
import type { RoomLabels } from './DanmakuFlow.tsx'
import type { DanmakuSetup } from './danmaku-setup.ts'
import { Check, Copy } from './icons.tsx'
import type { SuperChat } from './live-danmaku.ts'
import { handleCardPointerMove } from './studio-motion.ts'
import { SuperChatIdentity, superChatCardClass } from './SuperChatIdentity.tsx'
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
  const session = createDialogSession(() => props.open)
  return (
    <Modal
      open={props.open}
      onDismiss={() => props.onClose()}
      title="醒目留言"
      closeLabel="关闭醒目留言"
      className="superchat-panel"
      finalFocus={props.finalFocus}
    >
      <Show when={session()} keyed>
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

  let copyTimer: number | undefined
  onCleanup(() => window.clearTimeout(copyTimer))

  async function handleCopy(key: string, value: string) {
    if (await copyText(value)) {
      setCopiedKey(key)
      window.clearTimeout(copyTimer)
      copyTimer = window.setTimeout(() => setCopiedKey(''), 1250)
    }
  }

  return (
    <>
      <ChoiceSelect
        kind="room"
        ariaLabel="醒目留言范围"
        value={filter()}
        options={scopes()}
        onChange={value => select(value)}
      />
      <Show when={visible().length === 0}>
        <p class="superchat-empty" role="status">暂未收到醒目留言</p>
      </Show>
      <ol class="superchat-list" aria-label="已收到的醒目留言">
        <For each={visible()} keyed={message => message.id}>
          {message => {
            const room = createMemo(() => props.labels.get(message().roomId))
            const textCopyKey = () => `sc-text:${message().id}`
            const uidCopyKey = () => `sc-uid:${message().id}`
            return (
              <li class={superChatCardClass(message().amount)} onPointerMove={handleCardPointerMove}>
                <span class="studio-prism-glint" aria-hidden="true" />
                <div class="superchat-meta">
                  <SuperChatIdentity
                    message={message()}
                    roomName={room()?.name}
                    onCopyUid={uid => void handleCopy(uidCopyKey(), uid)}
                    uidCopied={copiedKey() === uidCopyKey()}
                  >
                    <time datetime={new Date(message().occurredAt).toISOString()}>
                      {timeFormat.format(message().occurredAt)}
                    </time>
                  </SuperChatIdentity>
                </div>
                <button
                  type="button"
                  class={['superchat-text', { 'is-copied': copiedKey() === textCopyKey() }]}
                  aria-label={`复制醒目留言：${message().text}`}
                  onClick={() => void handleCopy(textCopyKey(), message().text)}
                >
                  <span>{message().text}</span>
                  <span class="sc-text-icon" aria-hidden="true">
                    <Show when={copiedKey() === textCopyKey()} fallback={<Copy size={13} />}>
                      <Check size={14} />
                    </Show>
                  </span>
                </button>
              </li>
            )
          }}
        </For>
      </ol>
      <span class="sr-only" role="status">
        {copiedKey() ? (copiedKey().startsWith('sc-uid:') ? '已复制 UID' : '已复制留言') : ''}
      </span>
    </>
  )
}
