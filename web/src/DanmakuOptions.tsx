import { RoomColorField } from './RoomColorField.tsx'
import { rangeFill } from './range-fill.ts'
import { NumberField } from './NumberField.tsx'
import { createEffect, createMemo, createSignal, createUniqueId, Show } from 'solid-js'
import { ChoiceSelect, choices, roomChoice } from './ChoiceSelect.tsx'
import { Check } from './icons.tsx'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/solid/checkbox'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/solid/collapsible'
import {
  areas,
  densities,
  outlines,
  parseHighlightUidInput,
  presentationPatch,
  type DanmakuIdentitySettings,
  setupForRoom,
  type DanmakuPresentation,
  type DanmakuSetup,
  type Font,
  type RoomLabel,
} from './danmaku-setup.ts'

const fontNames: Record<Font, string> = {
  sans: '系统无衬线', rounded: '圆体', serif: '系统衬线', mono: '等宽',
  heiti: '黑体', songti: '宋体', nsimsun: '新宋体', fangsong: '仿宋', yahei: '微软雅黑',
  yaheiLight: '微软雅黑 Light', notoLight: 'Noto Sans SemiLight', noto: 'Noto Sans Regular',
}

const areaChoices = areas.map(area => ({ value: String(area), label: `${area}%` }))
const densityChoices = choices(densities)
const outlineChoices = choices(outlines)
const fontChoices = choices({ room: '按来源字体', ...fontNames })
const sourceChoices = choices({ header: '主播标签和颜色', color: '仅颜色' })

function OptionCheckbox(props: {
  label: string
  title?: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  allowAgentWrite: boolean
}) {
  const id = createUniqueId()
  return (
    <div class="danmaku-checkbox" title={props.title}>
      <Checkbox
        id={id}
        class="sdk-checkbox"
        aria-label={props.label}
        data-agent-capability={props.allowAgentWrite ? 'danmaku.option' : undefined}
        data-agent-hidden={props.allowAgentWrite ? undefined : ''}
        checked={props.checked}
        onCheckedChange={value => props.onCheckedChange(value === true)}
      >
        <CheckboxIndicator class="sdk-checkbox-indicator">
          <Check size={11} strokeWidth={3} aria-hidden="true" />
        </CheckboxIndicator>
      </Checkbox>
      <label for={id}>{props.label}</label>
    </div>
  )
}

export function DanmakuIdentityControls(props: {
  settings: DanmakuIdentitySettings
  onChange: (patch: Partial<DanmakuIdentitySettings>) => void
  allowAgentWrite?: boolean
}) {
  return (
    <div class="danmaku-identity-controls" role="group" aria-label="弹幕身份显示">
      <OptionCheckbox
        label="显示粉丝牌"
        checked={props.settings.showMedal}
        allowAgentWrite={Boolean(props.allowAgentWrite)}
        onCheckedChange={showMedal => props.onChange({ showMedal })}
      />
      <OptionCheckbox
        label="弹幕字体颜色"
        title="仅按本房大航海身份着色，舰长蓝、提督粉紫、总督红。粉丝牌不影响正文颜色。"
        checked={props.settings.guardColors}
        allowAgentWrite={Boolean(props.allowAgentWrite)}
        onCheckedChange={guardColors => props.onChange({ guardColors })}
      />
    </div>
  )
}

export function DanmakuOptions(props: {
  setup: DanmakuSetup
  update: (patch: Partial<DanmakuSetup>) => void
  labels: ReadonlyMap<string, RoomLabel>
  focusedRoomId?: string
  onSkip?: () => void
  allowSuperChatInline?: boolean
  allowAgentWrite?: boolean
  desktopMode?: boolean
  desktopSendSupported?: boolean
  layout?: 'collapsible' | 'inline-hero'
}) {
  const [panelOpen, setPanelOpen] = createSignal(false)
  let wallTrigger: HTMLButtonElement | undefined
  createEffect(panelOpen, open => {
    const group = wallTrigger?.parentElement
    if (!open || !group) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Element && !group.contains(event.target) && !event.target.closest('.dd-choice-menu, .dd-palette')) setPanelOpen(false)
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  })
  const [scope, setScope] = createSignal<string | undefined>(undefined)
  const [scopeRemoved, setScopeRemoved] = createSignal(false)
  const [colorRoom, setColorRoom] = createSignal('')
  const [uidDraft, setUidDraft] = createSignal(props.setup.highlightUids.join('\n'))
  const [uidNotice, setUidNotice] = createSignal('')
  const uidInputId = createUniqueId()
  const allowAgentWrite = () => props.allowAgentWrite ?? false
  const roomId = createMemo(() => scope() ?? props.focusedRoomId ?? '')
  const room = createMemo(() => props.labels.get(roomId()))
  const color = createMemo(() => props.labels.get(colorRoom()) ?? props.labels.values().next().value)
  const display = createMemo(() => setupForRoom(props.setup, room()?.id))
  const currentSkip = createMemo(() => setupForRoom(props.setup, props.focusedRoomId).skip)
  const roomChoices = createMemo(() => [...props.labels.values()].map(roomChoice))
  const scopeChoices = createMemo(() => [
    { value: '', label: '全局', hint: '未单设的参数沿用全局值', pinned: true },
    ...roomChoices().map(item => ({
      ...item,
      badge: props.setup.roomOverrides[item.value] ? '已单设' : undefined,
    })),
  ])
  const savedHighlightKey = createMemo(() => props.setup.highlightUids.join('\n'))

  createEffect(() => Boolean(scope() && !props.labels.has(scope()!)), removed => {
    if (!removed) return
    setScope('')
    setScopeRemoved(true)
  })

  createEffect(savedHighlightKey, nextKey => {
    setUidDraft(nextKey)
  })

  const applyHighlightUids = () => {
    const { uids, invalid } = parseHighlightUidInput(uidDraft())
    const normalized = uids.join('\n')
    setUidDraft(normalized)
    setUidNotice(
      invalid.length
        ? `已忽略无效 UID：${invalid.slice(0, 3).join('、')}${invalid.length > 3 ? ` 等 ${invalid.length} 项` : ''}`
        : '',
    )
    if (normalized !== savedHighlightKey()) props.update({ highlightUids: uids })
  }

  const clearHighlightUids = () => {
    setUidDraft('')
    setUidNotice('')
    if (props.setup.highlightUids.length) props.update({ highlightUids: [] })
  }

  const setDisplay = (patch: Partial<DanmakuPresentation>) => {
    props.update(presentationPatch(props.setup, room()?.id, patch))
  }

  const resetRoom = () => {
    const currentRoom = room()
    if (!currentRoom) return
    const roomOverrides = { ...props.setup.roomOverrides }
    delete roomOverrides[currentRoom.id]
    props.update({ roomOverrides })
  }

  const onOpacityChange = (event: Event & { currentTarget: HTMLInputElement }) => {
    const next = +event.currentTarget.value
    if (next !== display().opacity) setDisplay({ opacity: next })
  }

  const onSizeChange = (event: Event & { currentTarget: HTMLInputElement }) => {
    const next = +event.currentTarget.value
    if (next !== display().size) setDisplay({ size: next })
  }

  const onSpeedChange = (event: Event & { currentTarget: HTMLInputElement }) => {
    const next = +event.currentTarget.value
    if (next !== display().speed) setDisplay({ speed: next })
  }

  const onSkipCountChange = (input: HTMLInputElement) => {
    if (!input.value || !input.validity.valid) return
    if (input.valueAsNumber !== display().skip) setDisplay({ skip: input.valueAsNumber })
  }

  const setRoomColor = (id: string, next: string) => {
    const selected = color()
    if (!selected || id !== selected.id || next === selected.color.toLowerCase()) return
    props.update({ styles: { ...props.setup.styles, [id]: { color: next, font: selected.font } } })
  }

  const coreReadabilityFields = () => (
    <>
      <Show when={props.labels.size > 0}>
        <ChoiceSelect
          label="设置范围"
          kind="room"
          ariaLabel="弹幕设置范围"
          value={room()?.id ?? ''}
          onChange={value => { setScopeRemoved(false); setScope(value) }}
          options={scopeChoices()}
        />
      </Show>
      <Show when={scopeRemoved()}>
        <p role="status" class="capability-note">原房间已移除，当前编辑全局设置。</p>
      </Show>
      <Show when={room() && props.setup.roomOverrides[room()!.id]}>
        <button class="quiet-button danmaku-reset" type="button" onClick={resetRoom}>
          恢复跟随全局
        </button>
      </Show>
      <DanmakuIdentityControls settings={display()} onChange={setDisplay} allowAgentWrite={allowAgentWrite()} />
      <Show when={props.onSkip}>
        <label>
          字号
          <input
            aria-label="弹幕字号"
            type="range"
            min={16}
            max={34}
            value={display().size}
            style={rangeFill(display().size, 16, 34)}
            onInput={onSizeChange}
            onChange={onSizeChange}
          />
          <output>{display().size}px</output>
        </label>
        <label>
          速度
          <input
            aria-label="弹幕速度"
            type="range"
            min={45}
            max={200}
            value={display().speed}
            style={rangeFill(display().speed, 45, 200)}
            onInput={onSpeedChange}
            onChange={onSpeedChange}
          />
          <output>{display().speed}px/s</output>
        </label>
        <label>
          不透明度
          <input
            aria-label="弹幕不透明度"
            type="range"
            min={0}
            max={100}
            value={display().opacity}
            style={rangeFill(display().opacity, 0, 100)}
            onInput={onOpacityChange}
            onChange={onOpacityChange}
          />
          <output>{display().opacity}%</output>
        </label>
      </Show>
    </>
  )

  const advancedFields = () => (
    <>
      <Show when={props.onSkip}>
        <ChoiceSelect
          label="显示区域"
          ariaLabel="弹幕显示区域"
          value={String(display().area)}
          onChange={value => setDisplay({ area: +value as DanmakuPresentation['area'] })}
          options={areaChoices}
        />
        <ChoiceSelect
          label="密度"
          ariaLabel="弹幕密度"
          value={display().density}
          onChange={value => setDisplay({ density: value as DanmakuPresentation['density'] })}
          options={densityChoices}
        />
        <OptionCheckbox
          label="弹幕随屏幕缩放"
          checked={display().scaleWithScreen}
          allowAgentWrite={allowAgentWrite()}
          onCheckedChange={scaleWithScreen => setDisplay({ scaleWithScreen })}
        />
        <ChoiceSelect
          label="字体"
          ariaLabel="弹幕字体"
          value={display().font}
          onChange={value => setDisplay({ font: value as DanmakuPresentation['font'] })}
          options={fontChoices}
        />
        <OptionCheckbox
          label="粗体"
          checked={display().bold}
          allowAgentWrite={allowAgentWrite()}
          onCheckedChange={bold => setDisplay({ bold })}
        />
        <ChoiceSelect
          label="描边类型"
          ariaLabel="描边类型"
          value={display().outline}
          onChange={value => setDisplay({ outline: value as DanmakuPresentation['outline'] })}
          options={outlineChoices}
        />
      </Show>
      <Show when={!room()}>
        <ChoiceSelect
          label="来源"
          ariaLabel="弹幕来源样式"
          value={props.setup.source}
          onChange={value => props.update({ source: value === 'color' ? 'color' : 'header' })}
          options={sourceChoices}
        />
      </Show>
      <OptionCheckbox
        label="显示发送者昵称"
        checked={display().showSender}
        allowAgentWrite={allowAgentWrite()}
        onCheckedChange={showSender => setDisplay({ showSender })}
      />
      <Show when={props.onSkip && props.allowSuperChatInline !== false}>
        <OptionCheckbox
          label="单房间滚动醒目留言"
          checked={display().superChatInline}
          allowAgentWrite={allowAgentWrite()}
          onCheckedChange={superChatInline => setDisplay({ superChatInline })}
        />
      </Show>
      <OptionCheckbox
        label="合并同房间重复弹幕"
        checked={display().merge}
        allowAgentWrite={allowAgentWrite()}
        onCheckedChange={merge => setDisplay({ merge })}
      />
      <Show when={props.onSkip}>
        <div class="danmaku-skip">
          <NumberField
            label="跳过条数"
            min={1}
            max={100}
            value={display().skip}
            onInput={onSkipCountChange}
            onChange={input => { if (!input.value || !input.validity.valid) input.value = String(display().skip) }}
          />
          <button class="quiet-button" type="button" onClick={() => props.onSkip?.()}>
            跳过 {currentSkip()} 条待播
          </button>
        </div>
      </Show>
      <Show when={!room() ? color() : undefined}>
        {selectedColor => (
          <>
            <ChoiceSelect
              label="主播"
              kind="room"
              ariaLabel="设置弹幕颜色的主播"
              value={selectedColor().id}
              onChange={value => setColorRoom(value)}
              options={roomChoices()}
            />
            <RoomColorField room={selectedColor()} onApply={setRoomColor} />
          </>
        )}
      </Show>
    </>
  )

  const uidEditor = () => (
    <div class="danmaku-uid-editor">
      <div class="danmaku-uid-editor-head">
        <label for={uidInputId}>指定 UID 高亮（全局）</label>
        <Show when={props.setup.highlightUids.length > 0}>
          <span class="danmaku-uid-count">{props.setup.highlightUids.length} 个</span>
        </Show>
      </div>
      <p class="capability-note">名单中的 UID 在焦点房间进房时也会提醒。</p>
      <textarea
        id={uidInputId}
        aria-label="指定高亮 UID"
        rows={2}
        value={uidDraft()}
        placeholder="输入 B 站 UID，支持换行、空格或逗号分隔"
        onInput={event => {
          setUidDraft(event.currentTarget.value)
          if (uidNotice()) setUidNotice('')
        }}
        onKeyDown={event => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            applyHighlightUids()
          }
        }}
      />
      <div class="danmaku-uid-actions">
        <button class="quiet-button" type="button" onClick={applyHighlightUids}>
          应用 UID 高亮
        </button>
        <Show when={props.setup.highlightUids.length > 0 || uidDraft().trim().length > 0}>
          <button class="quiet-button" type="button" onClick={clearHighlightUids}>
            清空
          </button>
        </Show>
      </div>
      <Show when={uidNotice()}>
        {notice => <p class="danmaku-uid-notice" role="status">{notice()}</p>}
      </Show>
    </div>
  )

  return (
    <Show
      when={props.layout === 'inline-hero'}
      fallback={(
        <Collapsible
          class="danmaku-options"
          data-agent-capability="danmaku.options-panel"
          open={panelOpen()}
          onOpenChange={open => setPanelOpen(open)}
          onKeyDown={event => {
            if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || !panelOpen()) return
            if (event.target.closest('.dd-choice[aria-expanded="true"], .dd-choice-menu, .dd-palette')) return
            event.preventDefault()
            setPanelOpen(false)
            wallTrigger?.focus()
          }}
        >
          <CollapsibleTrigger ref={el => { wallTrigger = el }} class="disclosure-trigger">弹幕设置</CollapsibleTrigger>
          <CollapsiblePanel class="disclosure-panel">
            <div class="danmaku-option-fields">
              {coreReadabilityFields()}
              {advancedFields()}
              {uidEditor()}
              <p class="capability-note">
                {props.desktopMode
                  ? (props.desktopSendSupported
                    ? '在画面底部的「发弹幕」面板发送弹幕、启动独轮车或使用词库本地排练。发送需在本机 B 站账号菜单中单独开启发送授权。'
                    : '在画面底部的「发弹幕」面板查看直播间表情与词库排练。当前桌面端版本仅支持只读同步。')
                  : '在画面底部的「发弹幕」面板手动发送或启动独轮车。发送需要在浏览器扩展中授权。'}
              </p>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      )}
    >
      <div class="danmaku-options danmaku-options-hero">
        <div class="danmaku-option-fields is-core">
          {coreReadabilityFields()}
        </div>
        {uidEditor()}
        <Collapsible class="danmaku-options danmaku-advanced-options" data-agent-capability="danmaku.options-panel">
          <CollapsibleTrigger class="disclosure-trigger">字体 · 描边 · 区域与过滤</CollapsibleTrigger>
          <CollapsiblePanel class="disclosure-panel">
            <div class="danmaku-option-fields">
              {advancedFields()}
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </div>
    </Show>
  )
}
