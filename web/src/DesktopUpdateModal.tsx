import { createDialogView } from './panel-presence.ts'
import { createMemo, Show } from 'solid-js'
import { AlertTriangle } from './icons.tsx'
import { Modal, resolveModalFinalFocus } from './Modal.tsx'
import type { DesktopUpdate, UpdateSnapshot } from './use-desktop-update.ts'

const statusText: Record<UpdateSnapshot['phase'], string> = {
  offer: '发现新版本',
  download: '正在下载',
  verifying: '正在准备安装',
  confirming: '正在准备安装',
  waiting: '正在等待切片导出完成',
  dialog: '请先完成其他窗口中的操作',
  installing: '正在安装，DD 将自动重新打开',
  error: '更新未完成',
  withdrawn: '版本已变更',
}

function size(bytes: number) {
  return (bytes / 1_000_000).toFixed(1) + ' MB'
}

export function DesktopUpdateModal(props: { update: DesktopUpdate; fallback: () => HTMLElement | undefined }) {
  const { open, pending, respond } = props.update
  const { session, view } = createDialogView(open, () => ({
    snapshot: props.update.snapshot(), notice: props.update.notice(),
  }))
  const snapshot = () => view()?.snapshot
  const notice = () => view()?.notice
  const phase = createMemo(() => snapshot()?.phase ?? 'offer')
  const progress = createMemo(() => !['offer', 'error', 'withdrawn'].includes(phase()))
  const locked = createMemo(() => pending() || phase() === 'installing')
  const notes = createMemo(() => (snapshot()?.notes ?? '').split('\n')
    .map(line => line.trim().replace(/^[-*•]\s+/, '')).filter(Boolean))
  const percent = createMemo(() => {
    const state = snapshot()
    if (state?.phase === 'confirming') return undefined
    if (state?.phase !== 'download') return 100
    if (!state.total) return undefined
    return Math.min(100, Math.floor((state.received ?? 0) * 100 / state.total))
  })
  const bytes = createMemo(() => {
    const state = snapshot()
    if (state?.phase !== 'download') return ''
    const amount = size(state.received ?? 0)
    if (state.total) return amount + ' / ' + size(state.total)
    return state.received ? amount : '正在连接…'
  })
  let opener: HTMLElement | undefined
  const dismiss = () => {
    if (locked()) return
    void respond(phase() === 'withdrawn' ? 'dismiss' : progress() ? 'cancel' : 'later')
  }

  return (
    <Show when={session()} keyed>
      {_visible => {
        opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
        return (
          <Modal open={open()}
            className="update-dialog" title="软件更新" initialFocus="close"
            motionOrigin={() => null}
            finalFocus={() => resolveModalFinalFocus(opener, [props.fallback])}
            closeDisabled={locked()}
            closeLabel={progress() ? '取消更新' : '关闭'}
            onDismiss={dismiss}
          >
            <div class="update-version">
              <img width="40" height="40" alt="" src="/icons/dd-192.png" />
              <div>
                <strong>OpenVUP DD {snapshot()?.version}</strong>
                <span>当前版本 {snapshot()?.currentVersion}</span>
              </div>
            </div>
            <Show when={phase() === 'offer' && notes().length > 0}>
              <ul class="update-notes" aria-label="版本说明">
                {notes().map(note => <li>{note}</li>)}
              </ul>
            </Show>
            <Show when={progress()}>
              <div class="update-stage" role="status">
                <span>{statusText[phase()]}</span>
                <span aria-hidden="true">{phase() === 'download' && percent() !== undefined ? percent() + '%' : ''}</span>
              </div>
              <div
                class="update-track" role="progressbar" aria-label="下载进度"
                aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent()}
                aria-valuetext={bytes() || statusText[phase()]}
              >
                <div style={{ transform: 'scaleX(' + (percent() ?? 100) / 100 + ')' }} />
              </div>
            </Show>
            <Show when={phase() === 'error' || phase() === 'withdrawn'}>
              <div role="alert" class="update-explanation">
                <AlertTriangle size={16} aria-hidden="true" />
                <span>{snapshot()?.message || statusText[phase()]}</span>
              </div>
            </Show>
            <Show when={phase() === 'offer'}>
              <p>如有导出任务，DD 会等它结束再安装。安装后自动重启应用。</p>
            </Show>
            <Show when={notice()}><p role="alert">{notice()}</p></Show>
            <div class="dialog-actions">
              <span class="update-amount">{bytes()}</span>
              <Show when={phase() !== 'installing' && phase() !== 'withdrawn'}>
                <button class="quiet-button" type="button" disabled={locked()} onClick={dismiss}>
                  {progress() ? '取消' : '稍后'}
                </button>
              </Show>
              <Show when={!progress()}>
                <button class="add-button" type="button" disabled={locked()}
                  onClick={() => void respond(phase() === 'offer' ? 'accept' : phase() === 'error' ? 'retry' : 'dismiss')}>
                  {phase() === 'offer' ? '立即更新' : phase() === 'error' ? '重试' : '知道了'}
                </button>
              </Show>
            </div>
          </Modal>
        )
      }}
    </Show>
  )
}
