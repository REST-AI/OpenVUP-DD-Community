import { createViewMotion } from './view-motion.ts'
import { NumberField } from './NumberField.tsx'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { ChoiceSelect, choices } from './ChoiceSelect.tsx'
import { Download, FolderOpen, RefreshCw, Scissors, Trash2, X } from './icons.tsx'
import type { Room } from './RoomTile.tsx'
import {
  formatDurationSec,
  formatWallClockMs,
  type ClipExportMode,
  type FocusCue,
} from './studio-clipper-model.ts'
import type { StudioClipper } from './use-studio-clipper.ts'

const bufferLimits = choices({ 4: '4 路', 8: '8 路', 16: '16 路' })

type InboxFilter = 'all' | 'room' | 'exported'

const ORIGIN_LABELS: Record<FocusCue['origin'], string> = {
  capture: '抓拍 C',
  marker: '打点 M',
  superchat: 'SC',
  guard: '大航海',
  peak: '热力波峰',
}

export function StudioClipInspectorTab(props: {
  apple: boolean
  room: Room
  clipper: StudioClipper
  onSelectRoom: (roomId: string) => void
}) {
  const [inboxFilter, setInboxFilter] = createSignal<InboxFilter>('all')

  let inbox: HTMLDivElement | undefined
  createViewMotion(() => ['all', 'room', 'exported'].indexOf(inboxFilter()), () => inbox)
  const sel = () => props.clipper.selection()
  const activeSrc = () => props.clipper.activeSource()
  const roomSession = createMemo(() => props.clipper.resolveSessionForRoom(props.room))
  const inClipMode = () => props.clipper.subMode() === 'clip' && Boolean(sel()) && Boolean(activeSrc())

  const bufferStatus = createMemo(() => {
    if (!props.clipper.available()) return 'DVR 服务未连接'
    const id = props.room.bili?.id
    const status = props.clipper.admission()
    if (id && status) {
      if (status.cooling.includes(id)) return '重连失败 · 暂时让出名额'
      if (status.health[id] === 'failed') return '正在刷新线路'
      if (status.health[id] === 'fallback') return '复用中断 · 切换直连'
      if (!status.selected.includes(id) && !roomSession()) return '尚未分配缓冲'
      if (roomSession()?.interrupted) return '正在重连 · 可剪历史'
      if (roomSession() && status.health[id] === 'shared') return '已就绪 · 复用观看流'
      if (roomSession() && status.health[id] === 'direct') return '已就绪 · 独立拉流'
    }
    return roomSession() ? 'DVR 缓冲已就绪' : '等待本房缓冲'
  })

  const filteredCues = createMemo(() => {
    const list = props.clipper.cues()
    const filter = inboxFilter()
    if (filter === 'exported') return list.filter(c => c.status === 'exported')
    const pending = list.filter(c => c.status === 'pending')
    if (filter === 'room') {
      return pending.filter(c => c.sourceId === props.room.id || (props.room.bili && c.roomId === props.room.bili.id))
    }
    return pending
  })

  const exportButtonLabel = createMemo(() => {
    const current = sel()
    if (!current) return '展开快切后导出'
    const dur = formatDurationSec(current.outMs - current.inMs)
    const ext = `.${current.container}`
    if (current.exportMode === 'sync-multi-files') {
      const count = Math.max(1, current.selectedSourceIds.length)
      return `同步导出 ${count} 路 ${ext} (${dur})`
    }
    if (current.exportMode === 'side-by-side') {
      return `导出双源并排 ${ext} (${dur})`
    }
    return `立即导出 ${ext} (${dur})`
  })

  const queueSummary = createMemo(() => {
    const list = props.clipper.jobs()
    const active = list.filter(j => j.status === 'queued' || j.status === 'running').length
    const done = list.filter(j => j.status === 'completed').length
    if (!list.length) return '暂无导出任务'
    return `${active > 0 ? `${active} 进行中 · ` : ''}${done} 已完成`
  })

  function nudgeRange(edge: 'in' | 'out', deltaMs: number) {
    props.clipper.updateSelection(prev => ({
      ...prev,
      inMs: edge === 'in' ? prev.inMs + deltaMs : prev.inMs,
      outMs: edge === 'out' ? prev.outMs + deltaMs : prev.outMs,
    }))
  }

  return (
    <div class="clip-inspector-tab" data-testid="studio-clip-inspector-tab">
      {/* Zone 1 (~36%): Current Selection Fast Export Controls */}
      <section class="clip-zone-export" aria-label="当前选区快切参数">
        <div class="clip-zone-hd">
          <span>当前快切参数</span>
          <Show
            when={inClipMode()}
            fallback={(
              <span class="clip-zone-meta">
                {bufferStatus()}
              </span>
            )}
          >
            <span class="clip-zone-meta is-ok">
              {sel()!.container === 'mp4' && sel()!.remuxOnly && sel()!.exportMode !== 'side-by-side'
                ? '免重编码流直切'
                : sel()!.container === 'mov'
                  ? '剪辑母带封装'
                  : '同步合流输出'}
            </span>
          </Show>
        </div>

        <Show
          when={inClipMode() && sel()}
          fallback={(
            <>
              <Show when={props.clipper.available() && props.clipper.admission()}>
                <div class="clip-dvr-settings">
                  <ChoiceSelect
                    label="缓冲上限"
                    ariaLabel="DVR 缓冲路数"
                    value={String(props.clipper.settings().maxSources)}
                    options={bufferLimits}
                    onChange={value => props.clipper.configure({ ...props.clipper.settings(), maxSources: Number(value) })}
                  />
                  <NumberField
                    label="磁盘预算"
                    ariaLabel="DVR 磁盘预算 GiB"
                    suffix="GiB"
                    min={1}
                    max={128}
                    value={props.clipper.settings().budgetGiB}
                    onChange={input => {
                      const budgetGiB = input.valueAsNumber
                      if (Number.isInteger(budgetGiB) && budgetGiB >= 1 && budgetGiB <= 128) {
                        props.clipper.configure({ ...props.clipper.settings(), budgetGiB })
                      } else input.value = String(props.clipper.settings().budgetGiB)
                    }}
                  />
                  <small>按路均分，单路最多 {props.clipper.settings().budgetGiB * 1024 / props.clipper.settings().maxSources} MiB 或 60 分钟。调低预算会淘汰旧片段。</small>
                </div>
              </Show>
              <div class="clip-idle-card">
                <p>
                  {props.clipper.available()
                    ? roomSession()
                      ? '按 C 展开快切，选取最近 30 秒或已有的较短片段。'
                      : '缓冲就绪后可剪辑。此前的打点只记录时间，无法补录历史画面。'
                    : 'DVR 服务暂不可用，当前只能记录时间标记。'}
                </p>
                <button
                  type="button"
                  class="clip-primary-btn"
                  disabled={!roomSession()}
                  data-testid="clip-inspector-enter-btn"
                  onClick={() => props.clipper.enterClipMode({ sourceId: props.room.id })}
                >
                  <Scissors size={13} aria-hidden="true" />
                  <span>展开即时重放快切</span>
                  <kbd>C</kbd>
                </button>
              </div>
            </>
          )}
        >
          {current => (
            <>
              <label class="clip-field">
                <span class="sr-only">切片标题</span>
                <input
                  type="text"
                  class="clip-title-input"
                  value={current().title}
                  placeholder="输入切片标题 / 文件名"
                  aria-label="切片标题"
                  data-testid="clip-title-input"
                  onInput={e => props.clipper.setTitle(e.currentTarget.value)}
                />
              </label>

              <div class="clip-range-nudge-row">
                <span class="clip-range-text">
                  {formatWallClockMs(current().inMs)} → {formatWallClockMs(current().outMs)}
                </span>
                <div class="clip-nudge-btns">
                  <button type="button" class="clip-nudge-btn" title="入点前移 5 秒" onClick={() => nudgeRange('in', -5_000)}>入-5s</button>
                  <button type="button" class="clip-nudge-btn" title="出点后延 5 秒" onClick={() => nudgeRange('out', 5_000)}>出+5s</button>
                </div>
              </div>

              <div class="clip-prop-row">
                <span>实时画面 (LIVE 小窗)</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={current().showLivePip ? 'true' : 'false'}
                  aria-label="显示实时画面小窗"
                  class={['clip-switch', { 'is-on': current().showLivePip }]}
                  data-testid="clip-live-pip-toggle"
                  onClick={() => props.clipper.toggleLivePip()}
                />
              </div>

              <div class="clip-prop-row">
                <span>封装格式</span>
                <div class="clip-seg-rail" role="radiogroup" aria-label="输出封装格式">
                  <For each={props.clipper.capabilities().containers}>
                    {fmt => (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={current().container === fmt ? 'true' : 'false'}
                        class={['clip-seg-btn', { 'is-active': current().container === fmt }]}
                        data-testid={`clip-fmt-${fmt}`}
                        onClick={() => props.clipper.setContainer(fmt)}
                      >
                        .{fmt}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              <div class="clip-prop-row">
                <span>多源输出</span>
                <div class="clip-seg-rail" role="radiogroup" aria-label="多源输出模式">
                  <For
                    each={[
                      { id: 'single' as ClipExportMode, label: '当前源' },
                      { id: 'sync-multi-files' as ClipExportMode, label: '多源同步' },
                      { id: 'side-by-side' as ClipExportMode, label: '双源并排' },
                    ]}
                  >
                    {item => (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={current().exportMode === item.id ? 'true' : 'false'}
                        class={['clip-seg-btn', { 'is-active': current().exportMode === item.id }]}
                        disabled={(item.id !== 'single' && props.clipper.orderedSources().length < 2)
                          || (item.id === 'side-by-side' && !props.clipper.capabilities().supportsSideBySide)}
                        data-testid={`clip-mode-${item.id}`}
                        onClick={() => props.clipper.setExportMode(item.id)}
                      >
                        {item.label}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              <Show when={current().exportMode === 'sync-multi-files' && props.clipper.orderedSources().length > 1}>
                <div class="clip-multi-sources" role="group" aria-label="勾选同步导出的来源">
                  <For each={props.clipper.orderedSources()}>
                    {src => {
                      const checked = () => current().selectedSourceIds.includes(src.sourceId)
                      return (
                        <button
                          type="button"
                          class={['clip-src-check', { 'is-checked': checked() }]}
                          disabled={src.sourceId === current().primarySourceId}
                          aria-pressed={checked() ? 'true' : 'false'}
                          onClick={() => props.clipper.toggleSelectedSource(src.sourceId)}
                        >
                          {src.name}
                        </button>
                      )
                    }}
                  </For>
                </div>
              </Show>

              <Show when={activeSrc()?.sourceType === 'bilibili' && props.clipper.capabilities().supportsSidecarAss}>
                <div class="clip-prop-row">
                  <span>附带同步弹幕 (.ass 旁车)</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={current().sidecarAss ? 'true' : 'false'}
                    aria-label="附带同步弹幕 ASS 文件"
                    class={['clip-switch', { 'is-on': current().sidecarAss }]}
                    data-testid="clip-sidecar-ass-toggle"
                    onClick={() => props.clipper.toggleSidecarAss()}
                  />
                </div>
              </Show>

              <Show when={props.clipper.exportError()}>
                {err => <p class="clip-export-error" role="alert">{err()}</p>}
              </Show>

              <button
                type="button"
                class="clip-primary-btn"
                disabled={props.clipper.submitting()}
                data-testid="studio-clip-export-btn"
                onClick={() => void props.clipper.submitExport()}
              >
                <Download size={13} aria-hidden="true" />
                <span>{props.clipper.submitting() ? '正在提交队列…' : exportButtonLabel()}</span>
                <kbd>E</kbd>
              </button>
            </>
          )}
        </Show>
      </section>

      {/* Zone 2 (~44%, flex: 1): Cross-Room Focus Inbox */}
      <section class="clip-zone-inbox" aria-label="跨房焦点收件箱" data-testid="studio-focus-inbox">
        <div class="clip-zone-hd">
          <span>跨房焦点收件箱</span>
          <div class="clip-inbox-tools">
            <div class="clip-seg-rail is-compact" role="tablist" aria-label="焦点筛选">
              <For
                each={[
                  { id: 'all' as InboxFilter, label: `全部 (${props.clipper.pendingCueCount()})` },
                  { id: 'room' as InboxFilter, label: '本房' },
                  { id: 'exported' as InboxFilter, label: '已导' },
                ]}
              >
                {tab => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={inboxFilter() === tab.id ? 'true' : 'false'}
                    class={['clip-seg-btn', { 'is-active': inboxFilter() === tab.id }]}
                    onClick={() => setInboxFilter(tab.id)}
                  >
                    {tab.label}
                  </button>
                )}
              </For>
            </div>
            <button
              type="button"
              class="clip-mini-capture"
              title="标记最近 30 秒，无缓冲时仅记录时间"
              onClick={() => props.clipper.captureBlindCue(props.room, true)}
            >
              <Scissors size={11} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div ref={inbox} class="clip-inbox-list">
          <Show
            when={filteredCues().length > 0}
            fallback={(
              <div class="clip-empty-hint">
                观看墙按 <kbd>C</kbd> 盲抓、按 <kbd>M</kbd> 打点或房间出现大额 SC / 热力波峰时会自动汇入此处。
              </div>
            )}
          >
            <For each={filteredCues()} keyed={cue => cue.id}>
              {cue => {
                const isActive = () => sel()?.activeCueId === cue().id
                return (
                  <div
                    class={['clip-cue-card', { 'is-active': isActive(), 'is-exported': cue().status === 'exported' }]}
                    data-testid="clip-cue-card"
                  >
                    <button
                      type="button"
                      class="clip-cue-main"
                      onClick={() => props.clipper.selectFocusCue(cue(), props.onSelectRoom)}
                    >
                      <div class="clip-cue-top">
                        <span class="clip-cue-source">
                          <i class={`clip-cue-dot is-${cue().origin}`} aria-hidden="true" />
                          <span>{cue().sourceName}</span>
                          <Show when={cue().sourceType !== 'bilibili'}>
                            <em class="clip-cue-type">{cue().sourceType.toUpperCase()}</em>
                          </Show>
                        </span>
                        <span class={`clip-cue-origin is-${cue().origin}`}>
                          {cue().amountRmb ? `¥${cue().amountRmb} ` : ''}
                          {cue().markerOnly ? '仅时间标记' : ORIGIN_LABELS[cue().origin]} · {formatWallClockMs(cue().anchorMs)}
                        </span>
                      </div>
                      <div class="clip-cue-title">{cue().title}</div>
                    </button>
                    <Show when={cue().status === 'pending'}>
                      <button
                        type="button"
                        class="clip-cue-dismiss"
                        aria-label={`忽略焦点 ${cue().title}`}
                        title="忽略此焦点"
                        onClick={() => props.clipper.dismissCue(cue().id)}
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    </Show>
                  </div>
                )
              }}
            </For>
          </Show>
        </div>
      </section>

      {/* Zone 3 (~20%): Background Export Queue */}
      <section class="clip-zone-queue" aria-label="后台出片队列" data-testid="studio-export-queue">
        <div class="clip-zone-hd">
          <button type="button" class="clip-job-act" onClick={event => props.clipper.openLibraryFrom(event.currentTarget)}>后台出片队列 · 查看全部</button>
          <span class="clip-zone-meta">{queueSummary()}</span>
        </div>

        <Show when={props.clipper.jobError()}>
          {err => <p class="clip-job-err" role="alert">{err()}</p>}
        </Show>
        <Show when={props.clipper.jobs().length > 0}>
          <div class="clip-queue-list">
            <For each={props.clipper.jobs()} keyed={job => job.jobId}>
              {job => (
                <div class={['clip-job-card', `is-${job().status}`]} data-testid="clip-job-card">
                  <div class="clip-job-top">
                    <span class="clip-job-name" title={job().title}>
                      {job().title}.{job().container}
                      <Show when={(job().sourceCount ?? job().outputs.length) > 1}>
                        <em> ×{job().sourceCount ?? job().outputs.length}</em>
                      </Show>
                    </span>
                    <span class="clip-job-state">
                      {job().status === 'completed'
                        ? '已完成'
                        : job().status === 'failed'
                          ? '失败'
                          : job().status === 'cancelled'
                            ? '已取消'
                            : `${Math.round(job().progress)}%`}
                    </span>
                  </div>

                  <div class={['clip-job-bar', `is-${job().status}`]}>
                    <i style={{ width: `${job().status === 'completed' ? 100 : Math.max(8, Math.round(job().progress))}%` }} />
                  </div>

                  <Show when={job().error}>
                    {err => <div class="clip-job-err">{err().message}</div>}
                  </Show>

                  <div class="clip-job-actions">
                    <Show when={job().status === 'completed'}>
                      <For each={job().outputs}>
                        {output => (
                          <Show when={window.openvupDDClips && output.path} fallback={
                            <Show when={output.downloadUrl} fallback={
                              <span class="clip-job-path" title={output.path}>
                                <FolderOpen size={10} aria-hidden="true" />
                                <span>{output.filename}</span>
                              </span>
                            }>
                              <a class="clip-job-act" href={output.downloadUrl} download={output.filename} title={output.filename}>
                                <Download size={10} aria-hidden="true" />
                                <span>{output.filename}</span>
                              </a>
                          </Show>
                          }>
                            <button type="button" class="clip-job-act" title={output.path}
                              onClick={event => props.clipper.openLibraryFrom(event.currentTarget)}>
                              <FolderOpen size={10} aria-hidden="true" /><span>{output.filename}</span>
                            </button>
                          </Show>
                        )}
                      </For>
                    </Show>
                    <Show when={job().status === 'failed' && job().requestSnapshot}>
                      <button type="button" class="clip-job-act" onClick={() => void props.clipper.retryJob(job())}>
                        <RefreshCw size={10} aria-hidden="true" />
                        <span>重试</span>
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="clip-job-del"
                      aria-label={`移除任务 ${job().title}`}
                      onClick={() => void props.clipper.deleteJob(job().jobId)}
                    >
                      <Trash2 size={10} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>
      </section>
    </div>
  )
}
