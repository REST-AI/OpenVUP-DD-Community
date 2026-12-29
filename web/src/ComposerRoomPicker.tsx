import { createPanelPresence } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from 'solid-js'
import { AnchorAvatar } from './AnchorAvatar.tsx'
import { Check, ChevronDown } from './icons.tsx'
import { FloatingPillList } from './FloatingPillList.tsx'
import { RollingRoomId } from './RollingRoomId.tsx'
import type { ComposerRoom } from './composer-types.ts'
import { hasDuplicateRoomName, type ComposerFollowMode } from './danmaku-wheel.ts'

export { hasDuplicateRoomName }

export function ComposerRoomPicker(props: {
  rooms: readonly ComposerRoom[]
  autoTargetBiliId?: string
  manualTargetId?: string | null
  missingTarget: boolean
  followMode: ComposerFollowMode
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelectManual: (biliId: string) => void
  onToggleFollow: (follow: boolean) => void
  onCopiedRoomId?: (room: ComposerRoom) => void
  onCopyRoomIdFailed?: (room: ComposerRoom) => void
  onRequestFocusInput?: () => void
}) {
  const picker = createPanelPresence(() => props.open)
  const listboxId = createUniqueId()
  const switchLabelId = createUniqueId()
  let rootRef: HTMLDivElement | undefined
  let triggerRef: HTMLButtonElement | undefined
  let listboxRef: HTMLDivElement | undefined

  const isFollowing = createMemo(() => !props.missingTarget && props.manualTargetId === undefined)
  const effectiveBiliId = createMemo(() =>
    props.missingTarget ? undefined : (props.manualTargetId ?? props.autoTargetBiliId),
  )
  const selectedRoom = createMemo(() => props.rooms.find(room => room.biliId === effectiveBiliId()))
  const selectedIndex = createMemo(() => props.rooms.findIndex(room => room.biliId === effectiveBiliId()))
  const followLabel = createMemo(() => (props.followMode === 'clicked' ? '跟随点选' : '跟随主焦点'))
  const duplicateNames = createMemo(() => {
    const counts = new Map<string, number>()
    for (const room of props.rooms) {
      counts.set(room.name, (counts.get(room.name) ?? 0) + 1)
    }
    return counts
  })
  const isDuplicateName = (name: string) => (duplicateNames().get(name) ?? 0) > 1

  const triggerDisplayName = createMemo(() => {
    const room = selectedRoom()
    if (!room) return '重新选房'
    return isDuplicateName(room.name) ? `${room.name} ${room.biliId}` : room.name
  })

  const [highlightedIndex, setHighlightedIndex] = createSignal(-1)

  createEffect(
    () => props.open,
    open => {
      if (!open) {
        setHighlightedIndex(-1)
        return
      }
      const idx = selectedIndex()
      setHighlightedIndex(idx >= 0 ? idx : 0)
      queueMicrotask(() => {
        if (!props.open || !listboxRef) return
        const activeOption = listboxRef.querySelector<HTMLElement>(`[data-index="${idx >= 0 ? idx : 0}"]`)
        activeOption?.scrollIntoView({ block: 'nearest' })
        listboxRef.focus({ preventScroll: true })
      })

      const handleOutside = (event: PointerEvent) => {
        if (event.target instanceof Node && rootRef && !rootRef.contains(event.target)) {
          event.preventDefault()
          event.stopPropagation()
          props.onOpenChange(false)
          const swallowClick = (clickEvent: MouseEvent) => {
            clickEvent.preventDefault()
            clickEvent.stopPropagation()
          }
          document.addEventListener('click', swallowClick, { capture: true, once: true })
          window.setTimeout(() => document.removeEventListener('click', swallowClick, true), 400)
        }
      }
      document.addEventListener('pointerdown', handleOutside, true)
      return () => document.removeEventListener('pointerdown', handleOutside, true)
    },
  )

  function selectRoomByIndex(index: number) {
    const room = props.rooms[index]
    if (!room) return
    props.onSelectManual(room.biliId)
    props.onOpenChange(false)
    props.onRequestFocusInput?.()
  }

  function handleToggleFollow() {
    if (isFollowing()) {
      const currentId = props.autoTargetBiliId ?? props.rooms[0]?.biliId
      if (currentId) props.onSelectManual(currentId)
    } else {
      props.onToggleFollow(true)
    }
  }

  function handleTriggerKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return
    if (props.open) {
      handlePopoverKeyDown(event)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      props.onOpenChange(true)
    }
  }

  function handlePopoverKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return
    const count = props.rooms.length
    if (!count) return

    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      props.onOpenChange(false)
      triggerRef?.focus({ preventScroll: true })
      return
    }
    if (event.target instanceof HTMLButtonElement && event.target.classList.contains('rolling-id-pill')) {
      return
    }
    if (event.target instanceof HTMLButtonElement && event.target.getAttribute('role') === 'switch') {
      return
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      const next = (highlightedIndex() + 1 + count) % count
      setHighlightedIndex(next)
      listboxRef?.querySelector<HTMLElement>(`[data-index="${next}"]`)?.scrollIntoView({ block: 'nearest' })
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      const next = (highlightedIndex() - 1 + count) % count
      setHighlightedIndex(next)
      listboxRef?.querySelector<HTMLElement>(`[data-index="${next}"]`)?.scrollIntoView({ block: 'nearest' })
    } else if (event.key === 'Home') {
      event.preventDefault()
      setHighlightedIndex(0)
      listboxRef?.querySelector<HTMLElement>('[data-index="0"]')?.scrollIntoView({ block: 'nearest' })
    } else if (event.key === 'End') {
      event.preventDefault()
      setHighlightedIndex(count - 1)
      listboxRef?.querySelector<HTMLElement>(`[data-index="${count - 1}"]`)?.scrollIntoView({ block: 'nearest' })
    } else if (event.key === 'Enter' || event.key === ' ') {
      const idx = highlightedIndex()
      if (idx >= 0 && idx < count) {
        event.preventDefault()
        selectRoomByIndex(idx)
      }
    }
  }

  const triggerChoiceAttr = createMemo(() => {
    if (props.missingTarget) return ''
    return props.manualTargetId ?? 'follow'
  })

  const triggerAriaDesc = createMemo(() => {
    const room = selectedRoom()
    if (!room) return '重新选房'
    const modeText = isFollowing() ? followLabel() : '已固定'
    return `${room.name} ${room.biliId} ${modeText}`
  })

  return (
    <div ref={el => { rootRef = el }} class="composer-room-picker" data-testid="composer-room-picker">
      <button
        ref={el => { triggerRef = el }}
        type="button"
        role="combobox"
        class={[
          'composer-room-trigger',
          {
            'is-missing': props.missingTarget,
            'has-duplicate': Boolean(selectedRoom() && isDuplicateName(selectedRoom()!.name)),
          },
        ]}
        aria-label="目标直播间"
        aria-description={triggerAriaDesc()}
        aria-haspopup="listbox"
        aria-expanded={props.open ? 'true' : 'false'}
        aria-controls={listboxId}
        title={triggerAriaDesc()}
        data-agent-hidden=""
        data-kind="target"
        data-value={effectiveBiliId() ?? ''}
        data-choice={triggerChoiceAttr()}
        data-follow={isFollowing() ? 'true' : 'false'}
        data-placeholder={props.missingTarget ? '' : undefined}
        disabled={!props.rooms.length}
        onClick={() => props.onOpenChange(!props.open)}
        onKeyDown={handleTriggerKeyDown}
      >
        <Show when={selectedRoom()}>
          {room => <AnchorAvatar roomId={room().biliId} name={room().name} size={18} />}
        </Show>
        <span class="composer-room-trigger-name">{triggerDisplayName()}</span>
        <Show when={!props.missingTarget}>
          <span
            class={['composer-room-mode-dot', { 'is-pinned': !isFollowing() }]}
            aria-hidden="true"
            title={isFollowing() ? followLabel() : '已固定'}
          />
        </Show>
        <ChevronDown class="composer-room-chevron" size={11} aria-hidden="true" />
      </button>

      <Show when={picker.shown()}>
        <div
          class="composer-room-popover"
          data-dd-panel={picker.phase()}
          inert={picker.leaving()}
          data-testid="composer-room-popover"
          data-agent-hidden=""
          onKeyDown={handlePopoverKeyDown}
        >
        <div class="composer-room-follow-strip">
          <span id={switchLabelId} class="composer-room-follow-copy">
            <strong>{followLabel()}</strong>
            <span>切焦自动随动</span>
          </span>
          <button
            type="button"
            role="switch"
            class="composer-micro-switch"
            aria-labelledby={switchLabelId}
            aria-checked={isFollowing() ? 'true' : 'false'}
            data-testid="composer-follow-switch"
            onClick={handleToggleFollow}
          />
        </div>

        <FloatingPillList
          ref={el => { listboxRef = el }}
          id={listboxId}
          role="listbox"
          tabindex={-1}
          aria-label="目标直播间"
          class="composer-room-listbox"
          selectedIndex={selectedIndex()}
          itemHeight={32}
          gap={2}
        >
          <For each={props.rooms} keyed={room => room.biliId}>
            {(room, index) => {
              const selected = createMemo(() => room().biliId === effectiveBiliId())
              const highlighted = createMemo(() => highlightedIndex() === index())
              const dup = createMemo(() => isDuplicateName(room().name))
              const idleLabel = createMemo(() => {
                if (!selected()) return ''
                return isFollowing() ? '当前' : '固定'
              })
              const optionLabel = createMemo(() => {
                const stateWord = selected() ? (isFollowing() ? '当前 跟随' : '已固定') : ''
                return [room().name, room().biliId, stateWord].filter(Boolean).join(' ')
              })
              return (
                <div
                  role="option"
                  tabindex={-1}
                  class={[
                    'composer-room-option',
                    {
                      'is-selected': selected(),
                      'is-highlighted': highlighted(),
                    },
                  ]}
                  data-index={index()}
                  data-value={room().biliId}
                  data-room-id={room().biliId}
                  data-selected={selected() ? '' : undefined}
                  data-highlighted={highlighted() ? '' : undefined}
                  aria-selected={selected() ? 'true' : 'false'}
                  aria-label={optionLabel()}
                  onMouseEnter={() => setHighlightedIndex(index())}
                  onClick={() => selectRoomByIndex(index())}
                >
                  <AnchorAvatar roomId={room().biliId} name={room().name} size={20} />
                  <span class="composer-room-option-name">{room().name}</span>
                  <RollingRoomId
                    roomId={room().biliId}
                    roomName={room().name}
                    idleLabel={idleLabel()}
                    alwaysShowId={dup()}
                    onCopied={() => props.onCopiedRoomId?.(room())}
                    onCopyFailed={() => props.onCopyRoomIdFailed?.(room())}
                  />
                  <span class="composer-room-option-check" aria-hidden="true">
                    <Check size={12} strokeWidth={2.3} />
                  </span>
                </div>
              )
            }}
          </For>
        </FloatingPillList>
      </div>
      </Show>
    </div>
  )
}
