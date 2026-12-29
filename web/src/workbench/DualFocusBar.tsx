import { createPanelPresence } from '../panel-presence.ts'
import { createSignal, For, onSettled, Show } from 'solid-js'
import { Button } from '@ui-sdk/solid/button'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/solid/segmented-control'
import { ArrowLeftRight, ArrowUpDown, Check, ChevronDown, Columns2, RotateCcw, Rows2, Volume2, X } from '../icons.tsx'
import type { PaneLayout } from '../panes.ts'
import { navigateMenu } from './header-menu.ts'
import type { Navigation } from './use-navigation.ts'
import type { WallFocus } from './use-wall-focus.ts'
import type { WallState } from './use-wall-state.ts'

export function DualFocusBar(props: {
  wallState: WallState
  wallFocus: WallFocus
  navigation: Navigation
  layouts: PaneLayout[]
}) {
  const { activePinned, focused, selectManualFocus, visible } = props.wallFocus
  const { roomsById, effectiveDualMode, setDualArrangement, setResetVersion } = props.wallState
  const { swapPinnedPair, equalize, togglePin, changeLayout } = props.navigation
  const [open, setOpen] = createSignal(false)
  const menu = createPanelPresence(open)
  const pair = () => activePinned().length === 2
  const label = () => pair() ? '双焦点' : '多焦点'
  const name = (id: string) => roomsById().get(id)?.name ?? id
  let anchor!: HTMLDivElement
  let trigger!: HTMLButtonElement

  function close() {
    setOpen(false)
    trigger.focus({ preventScroll: true })
  }

  onSettled(() => {
    function dismiss(event: Event) {
      if (open() && event.target instanceof Node && !anchor.contains(event.target)) setOpen(false)
    }
    function escape(event: KeyboardEvent) {
      if (!open() || event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    window.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
      window.removeEventListener('keydown', escape, true)
    }
  })

  return (
    <div class="dual-focus" role="region" aria-label="多焦点控制栏" data-testid={pair() ? 'topbar-dual-focus' : 'topbar-multi-focus'}>
      <Show when={pair()}>
        <div class="dual-rooms c1-mode-rail" role="list" aria-label="当前主焦点">
          <For each={activePinned()}>
            {(id, index) => (
              <span role="listitem">
                <button type="button" class="c1-rail-btn dual-room"
                  aria-pressed={focused()?.id === id ? 'true' : 'false'}
                  aria-label={`切换到 ${name(id)} 声音焦点`}
                  title={`主${index() + 1} · 切换到 ${name(id)} 声音焦点`}
                  onClick={() => selectManualFocus(id)}
                >
                  <span class="sr-only">主{index() + 1}</span>
                  <Show when={focused()?.id === id} fallback={<em aria-hidden="true" data-index={index() + 1} />}>
                    <Volume2 size={14} aria-hidden="true" />
                  </Show>
                  <span class="dual-name">{name(id)}</span>
                </button>
              </span>
            )}
          </For>
        </div>
      </Show>
      <div class="dual-layout c1-mode-rail">
        <SegmentedControl class="dual-orientation" aria-label={label() + '排布'}
          data-agent-capability="layout.dual" value={effectiveDualMode()}
          onValueChange={next => {
            if (next === 'columns' || next === 'rows') setDualArrangement(next)
          }}
        >
          <SegmentedControlItem value="columns" class="c1-rail-btn" aria-label="左右并排" title="左右并排">
            <Columns2 size={14} aria-hidden="true" /><span>并排</span>
          </SegmentedControlItem>
          <SegmentedControlItem value="rows" class="c1-rail-btn" aria-label="上下叠放" title="上下叠放">
            <Rows2 size={14} aria-hidden="true" /><span>上下</span>
          </SegmentedControlItem>
        </SegmentedControl>
        <div ref={el => { anchor = el }} class="dual-anchor"
          onKeyDown={event => navigateMenu(event, anchor, () => setOpen(true))}
        >
          <button ref={el => { trigger = el }} type="button" class="c1-rail-btn dual-trigger"
            aria-haspopup="menu" aria-expanded={open() ? 'true' : 'false'} aria-label={label() + '更多操作'} title={label() + '更多操作'}
            onClick={() => setOpen(value => !value)}
          >
            <Show when={!pair()}>{activePinned().length} 路</Show>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
          <Show when={menu.shown()}>
            <div data-dd-panel={menu.phase()} inert={menu.leaving()} class="c1-popover-menu dual-focus-menu" role="menu" aria-label={label() + '更多操作'}>
              <div class="c1-popover-label">{label()}排布 · 余下 {visible().length - activePinned().length} 路</div>
              <For each={['columns', 'rows'] as const}>
                {mode => (
                  <button type="button" role="menuitem" class="c1-popover-item"
                    onClick={() => { setDualArrangement(mode); close() }}>
                    <Show when={mode === 'columns'} fallback={<Rows2 size={14} />}>
                      <Columns2 size={14} />
                    </Show>
                    {mode === 'columns' ? '左右并排' : '上下叠放'}
                    <Show when={effectiveDualMode() === mode}><Check size={14} class="dual-check" /></Show>
                  </button>
                )}
              </For>
              <button type="button" role="menuitem" class="c1-popover-item"
                onClick={() => { setResetVersion(value => value + 1); close() }}>
                <RotateCcw size={14} />重置比例
              </button>
              <div class="c1-popover-div" />
              <Show when={!pair()}>
                <div class="c1-popover-label">声音焦点</div>
                <For each={activePinned()}>
                  {(id, index) => (
                    <button type="button" role="menuitem" class="c1-popover-item"
                      aria-label={`切换到 ${name(id)} 声音焦点`} title={name(id)}
                      onClick={() => { selectManualFocus(id); close() }}>
                      <span>主{index() + 1}</span><span class="dual-name">{name(id)}</span>
                      <Show when={focused()?.id === id}><Volume2 size={14} class="dual-check" aria-label="当前声音焦点" /></Show>
                    </button>
                  )}
                </For>
                <div class="c1-popover-div" />
              </Show>
              <For each={activePinned()}>
                {id => (
                  <button type="button" role="menuitem" class="c1-popover-item" title={`移出主焦点 ${name(id)}`}
                    onClick={() => { close(); togglePin(id) }}>
                    <X size={14} /><span class="dual-name">移出主焦点 {name(id)}</span>
                  </button>
                )}
              </For>
              <div class="c1-popover-div" />
              <div class="c1-popover-label">切换到等大布局</div>
              <div class="dual-grid">
                <For each={props.layouts}>
                  {size => (
                    <button type="button" class="c1-rail-btn" role="menuitem"
                      aria-label={size === 'auto' ? '自动布局' : size + ' 格布局'}
                      onClick={() => { close(); changeLayout(size) }}>
                      {size === 'auto' ? '自动' : size}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Show>
        </div>
      </div>
      <Show when={pair()}>
        <button type="button" class="c1-rail-btn dual-swap" aria-label="互换" title="互换两个主焦点的相对位置" onClick={swapPinnedPair}>
          <Show when={effectiveDualMode() === 'columns'} fallback={<ArrowUpDown size={14} />}>
            <ArrowLeftRight size={14} />
          </Show>
        </button>
      </Show>
      <Button class="c1-rail-btn dual-exit" aria-keyshortcuts="Escape" aria-label="恢复等大"
        title="退出聚焦并恢复等大（Esc）" data-agent-capability="layout.reset" onClick={equalize}>
        <span>恢复等大</span><kbd>Esc</kbd><X size={14} aria-hidden="true" />
      </Button>
    </div>
  )
}
