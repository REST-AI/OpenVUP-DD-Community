import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { Modal } from './Modal.tsx'
import { copyText } from './clipboard.ts'
import type { StudioClipper } from './use-studio-clipper.ts'

type Library = {
  directory: string
  defaultDirectory: string
  hasLegacy: boolean
  historyError?: boolean
  history: { jobId: string; directory: string; files: string[]; createdAt: number }[]
}
type Operation = 'list' | 'choose' | 'reset' | 'destination' | 'legacy' | 'open' | 'folder'
declare global {
  interface Window {
    openvupDDClips?: (operation: Operation, jobId?: string, index?: number) => Promise<Library | null>
  }
}

export function ClipLibrary(props: { clipper: StudioClipper }) {
  const [library, setLibrary] = createSignal<Library>()
  const [notice, setNotice] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const native = window.openvupDDClips
  let revision = 0
  async function run(operation: Operation, id?: string, index?: number) {
    if (!native || !props.clipper.libraryOpen()) return
    const change = operation === 'choose' || operation === 'reset'
    if (change) setBusy(true)
    if (operation !== 'list') setNotice('')
    const current = ++revision
    try {
      const result = await native(operation, id, index)
      if (result && (change || current === revision)) setLibrary(result)
    } catch (error) {
      setNotice(String(error))
    } finally {
      if (change) {
        setBusy(false)
        if (current !== revision) void run('list')
      }
    }
  }
  const completed = createMemo(() => props.clipper.jobs().filter(j => j.status === 'completed').map(j => j.jobId).join(','))
  createEffect(completed, () => { void run('list') })
  const session = createMemo(() => props.clipper.jobs().filter(j => !library()?.history.some(h => h.jobId === j.jobId)))
  async function copy(path: string) {
    setNotice(await copyText(path) ? '已复制路径' : '复制失败，请手动选择路径')
  }

  return (
    <Modal open={props.clipper.libraryOpen()} title="导出任务" onDismiss={() => props.clipper.setLibraryOpen(false)} initialFocus="close">
      <Show when={native}>
        <p style={{ 'overflow-wrap': 'anywhere', 'user-select': 'text' }}>保存到 {library()?.directory}</p>
        <div class="clip-job-actions">
          <button class="quiet-button" disabled={busy()} onClick={() => void run('choose')}>选择目录</button>
          <button class="quiet-button" disabled={busy()} onClick={() => void run('reset')}>恢复默认</button>
          <button class="quiet-button" onClick={() => void run('destination')}>打开目录</button>
          <Show when={library()?.hasLegacy}>
            <button class="quiet-button" onClick={() => void run('legacy')}>查看旧版目录</button>
          </Show>
        </div>
        <p>更改目录只影响新任务，已有文件留在原处。</p>
      </Show>
      <Show when={library()?.historyError}><p role="alert">历史记录读取失败，已保存的视频仍在原目录。</p></Show>
      <p role="status">{notice() || props.clipper.exportError()}</p>
      <Show when={!session().length && !library()?.history.length}><p>暂无导出任务</p></Show>
      <For each={session()} keyed={j => j.jobId}>
        {job => (
          <div class="clip-job-card">
            <p>{job().title} · {job().status === 'failed' ? '失败' : job().status === 'cancelled' ? '已取消'
              : job().status === 'completed' ? '已完成' : job().status === 'queued' ? '排队中' : Math.round(job().progress) + '%'}</p>
            <Show when={job().error}><p role="alert">{job().error?.message}</p></Show>
            <Show when={job().historyError}><p>成片已保存，历史记录写入失败。</p></Show>
            <Show when={job().status === 'failed' && job().requestSnapshot}>
              <button class="quiet-button" onClick={() => void props.clipper.retryJob(job())}>重试</button>
            </Show>
            <For each={job().outputs}>
              {file => <a class="quiet-button" href={file.downloadUrl} download={file.filename}>{file.path ?? file.filename}</a>}
            </For>
          </div>
        )}
      </For>
      <For each={library()?.history ?? []}>
        {entry => (
          <div class="clip-job-card">
            <p style={{ 'overflow-wrap': 'anywhere', 'user-select': 'text' }}>{new Date(entry.createdAt).toLocaleString()} · 已完成<br/>{entry.directory}</p>
            <div class="clip-job-actions">
              <button class="quiet-button" onClick={() => void run('folder', entry.jobId)}>打开所在文件夹</button>
              <button class="quiet-button" onClick={() => void copy(entry.directory)}>复制目录</button>
            </div>
            <For each={entry.files}>
              {(file, index) => (
                <div class="clip-job-actions">
                  <button class="quiet-button" style={{ 'overflow-wrap': 'anywhere', 'white-space': 'normal' }}
                    onClick={() => void run('open', entry.jobId, index())}>打开 {file}</button>
                  <button class="quiet-button" onClick={() => void copy(entry.directory + (entry.directory.includes('\\') ? '\\' : '/') + file)}>复制路径</button>
                </div>
              )}
            </For>
          </div>
        )}
      </For>
    </Modal>
  )
}
