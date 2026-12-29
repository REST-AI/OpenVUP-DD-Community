import { createPanelPresence } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { ChoiceSelect, choices } from './ChoiceSelect.tsx'
import { ChevronLeft, ChevronRight, Download, FileText, X } from './icons.tsx'
import { codePointLength } from './danmaku-wheel.ts'
import {
  archiveImage, buildArchiveExample, buildTxtTemplate, fillTemplate, historyLines, libraryPresets, readBank, recentSongCue, resolveWheelLinesFromLibrary, saveBanks,
  type LibraryScene, type LibrarySource, type RoomHistory, type TextBanks,
} from './support-library.ts'
import { emoteUrl, type RoomEmoteCatalog, type RoomEmoteItem } from './live-danmaku.ts'
import type { Mixer } from './mixer.ts'

const librarySources = choices({ auto: '跟随本房场景', chat: '日常模板', song: '唱歌应援模板', archive: '本房历史弹幕' })
const rehearsalIntervals = [1, 3, 5, 10].map(n => ({ value: String(n), label: `${n} 秒 / 条` }))

function setting(key: string, fallback = '') {
  try { return localStorage.getItem('dd:support:' + key) ?? fallback } catch { return fallback }
}

function saveSetting(key: string, value: string) {
  try { localStorage.setItem('dd:support:' + key, value) } catch { /* This browser can still rehearse in memory. */ }
}

function initialSource(): LibrarySource {
  const saved = setting('source')
  return saved === 'archive' || saved === 'song' || saved === 'chat' ? saved : 'auto'
}

export function SupportLibrary(props: {
  catalog?: RoomEmoteCatalog
  mixer: Mixer
  mixerRoomId: string
  roomId: string
  displayRoom?: string
  host: string
  history?: { current: RoomHistory }
  maxLength: number
  sending: boolean
  onDraft: (line: string, emote?: RoomEmoteItem) => void
  onApplyToWheel?: (lines: string[], skippedMissing: number) => void
  onClose: () => void
}) {
  const [source, setSource] = createSignal<LibrarySource>(initialSource())
  const [chatCue, setChatCue] = createSignal(false)
  const [audioCue, setAudioCue] = createSignal<'song' | 'quiet' | 'unavailable'>('quiet')
  const song = createMemo(() => chatCue() || audioCue() === 'song')
  const [playing, setPlaying] = createSignal(false)
  const [seconds, setSeconds] = createSignal(3)
  const [keyword, setKeyword] = createSignal(setting(props.roomId + ':keyword'))
  const [songName, setSongName] = createSignal(setting(props.roomId + ':song'))
  const [stickerId, setStickerId] = createSignal(setting(props.roomId + ':sticker'))

  const roomStickers = createMemo(() => {
    const items = props.catalog?.packs.filter(p => p.scope === 'room' || p.scope === 'upower')
      .flatMap(pack => pack.emotes).filter(item => item.dmType === 1 && item.unlocked !== false) ?? []
    return [...new Map(items.map(item => [item.unique, item])).values()]
  })
  const replayStickers = createMemo(() => {
    const items = props.catalog?.packs.filter(p => p.scope === 'replay')
      .flatMap(pack => pack.emotes).filter(item => Boolean(emoteUrl(item.url))) ?? []
    return [...new Map(items.map(item => [item.unique, item])).values()]
  })
  const isReplayStickerMode = createMemo(() => roomStickers().length === 0 && replayStickers().length > 0)
  const stickers = createMemo(() => roomStickers().length > 0 ? roomStickers() : replayStickers())
  const sticker = createMemo(() => {
    const id = stickerId()
    if (id === 'text') return undefined
    const list = stickers()
    return list.find(item => item.unique === id)
      ?? (roomStickers().length > 0
        ? roomStickers().find(item => /打call|应援|荧光棒|鼓掌|比心/i.test(item.token))
        : replayStickers()[0])
  })

  const [version, setVersion] = createSignal(0)
  const [busy, setBusy] = createSignal(false)
  const [notice, setNotice] = createSignal('')
  const [showFormatGuide, setShowFormatGuide] = createSignal(false)
  const guide = createPanelPresence(showFormatGuide)
  const [loaded, setLoaded] = createSignal<{ key: string; lines: string[] } | undefined>(undefined)

  function downloadTemplate(filename: string, content: string, mimeType: string, label: string) {
    const blob = new Blob([content], { type: mimeType })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    setNotice(`已下载${label}（${filename}），编辑后点「导入文件」即可导入。`)
  }

  let worker: Worker | null = null
  let alive = true
  let selectionEl: HTMLInputElement | undefined

  const scene = createMemo<LibraryScene>(() =>
    source() === 'song' || (source() === 'auto' && song()) ? 'song' : 'chat',
  )
  const key = createMemo(() => source() === 'archive' ? 'room:' + props.roomId : scene())
  const lines = createMemo(() => {
    const current = loaded()
    return current?.key === key() ? current.lines : undefined
  })

  onSettled(() => {
    alive = true
    return () => {
      alive = false
      worker?.terminate()
      worker = null
    }
  })

  createEffect(
    () => ({ active: source() === 'auto', history: props.history, roomId: props.roomId }),
    ({ active, history, roomId }) => {
      if (!active) return
      const update = () => setChatCue(recentSongCue(history?.current[roomId]?.messages ?? [], Date.now()))
      update()
      const timer = window.setInterval(update, 1000)
      return () => window.clearInterval(timer)
    },
  )

  createEffect(
    () => ({ active: source() === 'auto', mixer: props.mixer, mixerRoomId: props.mixerRoomId }),
    ({ active, mixer, mixerRoomId }) => {
      if (!active) return
      let current: MediaElementAudioSourceNode | undefined
      let session: AbortController | undefined
      const check = () => {
        const node = mixer.songSource(mixerRoomId)
        if (node === current) return
        session?.abort()
        current = node
        setAudioCue('quiet')
        if (!node) return
        const { signal } = session = new AbortController()
        void import('./song-audio.ts').then(({ listenForSong }) => listenForSong(node, signal, setAudioCue))
          .catch(() => { if (!signal.aborted) setAudioCue('unavailable') })
      }
      check()
      const timer = window.setInterval(check, 500)
      return () => {
        window.clearInterval(timer)
        session?.abort()
        setAudioCue('quiet')
      }
    },
  )

  createEffect(
    () => ({ bankKey: key(), currentScene: scene(), currentSource: source(), tick: version() }),
    ({ bankKey, currentScene, currentSource }) => {
      let cancelled = false
      readBank(bankKey).then(bank => {
        if (!cancelled) setLoaded({ key: bankKey, lines: bank ?? (currentSource === 'archive' ? [] : libraryPresets[currentScene]) })
      }).catch(() => {
        if (cancelled) return
        setLoaded({ key: bankKey, lines: currentSource === 'archive' ? [] : libraryPresets[currentScene] })
        setNotice('浏览器无法读取本地词库。')
      })
      return () => { cancelled = true }
    },
  )

  function choose(next: LibrarySource) {
    setPlaying(false)
    setSource(next)
    saveSetting('source', next)
  }

  async function replace(banks: TextBanks, next: LibrarySource, description: string) {
    setPlaying(false)
    setBusy(true)
    try {
      await saveBanks(banks)
      if (alive) {
        choose(next)
        setLoaded(undefined)
        setVersion(v => v + 1)
        setNotice(description)
      }
    } catch {
      if (alive) setNotice('本地保存失败，请检查浏览器存储空间。原词库已保留。')
    } finally {
      if (alive) setBusy(false)
    }
  }

  function importFile(file: File) {
    setPlaying(false)
    setBusy(true)
    setNotice('正在读取文件…')
    const target = scene()
    worker?.terminate()
    const reader = new Worker(new URL('./support-library.worker.ts', import.meta.url), { type: 'module' })
    worker = reader
    function finish() { reader.terminate(); if (worker === reader) worker = null }
    reader.onmessage = ({ data }: MessageEvent<{ error?: string; banks: TextBanks; archive: boolean }>) => {
      finish()
      if (data.error) { setNotice(data.error); setBusy(false); return }
      const total = Object.values(data.banks).reduce((n, bank) => n + bank.length, 0)
      const rooms = Object.keys(data.banks).map(k => k.slice(5)).join('、')
      void replace(data.banks, data.archive ? 'archive' : target, data.archive
        ? `已导入 ${total} 条历史弹幕 · 房间 ${rooms}` : `已导入 ${total} 条${target === 'song' ? '应援' : '日常'}模板`)
    }
    reader.onerror = () => { finish(); setBusy(false); setNotice('文件读取失败，原词库已保留。') }
    reader.postMessage({ file, scene: target })
  }

  function capture() {
    const batch = historyLines(props.history?.current[props.roomId]?.messages ?? [])
    if (!batch.length) { setNotice('这个房间暂时没有收到弹幕。'); return }
    void replace({ ['room:' + props.roomId]: batch }, 'archive', `已从本房载入最近 ${batch.length} 条弹幕`)
  }

  const previewResetKey = createMemo(() => lines() && !busy() ? `${key()}:${version()}` : undefined)

  return (
    <section
      class="composer-popover wordbank-config-panel library-popover"
      aria-label="弹幕词库"
      data-testid="wordbank-config-panel"
    >
      <div class="composer-popover-head">
        <span>
          <strong>词库配置</strong>
          <small class="composer-popover-sub">{props.displayRoom ?? props.host}</small>
        </span>
        <button type="button" class="icon-button composer-mini-icon-btn" aria-label="关闭弹幕词库" onClick={() => props.onClose()}>
          <X size={13} />
        </button>
      </div>
      <div class="library-actions">
        <ChoiceSelect
          ariaLabel="词库来源"
          value={source()}
          disabled={busy()}
          options={librarySources}
          onChange={value => { choose(value as LibrarySource); setNotice('') }}
        />
        <input
          ref={el => { selectionEl = el }}
          hidden
          type="file"
          accept=".txt,.json,text/plain,application/json"
          aria-label="词库文件"
          onChange={e => {
            const file = e.currentTarget.files?.[0]
            e.currentTarget.value = ''
            if (file) importFile(file)
          }}
        />
        <button class="quiet-button compact-btn" type="button" disabled={busy()} onClick={() => selectionEl?.click()}>
          导入文件
        </button>
        <button
          class={['quiet-button compact-btn', { 'is-active': showFormatGuide() }]}
          type="button"
          aria-expanded={showFormatGuide() ? 'true' : 'false'}
          onClick={() => setShowFormatGuide(v => !v)}
        >
          <FileText size={12} aria-hidden="true" />格式与模板
        </button>
        <button class="quiet-button compact-btn" type="button" disabled={busy()} onClick={capture}>
          载入本房最近弹幕
        </button>
      </div>
      <Show when={guide.shown()}>
        <div class="library-guide-panel" data-dd-panel={guide.phase()} inert={guide.leaving()} data-testid="library-format-guide">
          <div class="library-guide-section">
            <strong>1. TXT 模板文件（.txt，≤ 4 MiB）</strong>
            <p>支持 UTF-8 或带 BOM 的 UTF-16，每行一句（自动忽略空行）。导入后替换当前目标模板（日常或唱歌应援），支持变量 <code>{'{主播}'}</code>、<code>{'{关键词}'}</code>、<code>{'{歌名}'}</code>、<code>{'{应援表情}'}</code>。</p>
            <div class="library-template-actions">
              <button
                type="button"
                class="quiet-button compact-btn"
                onClick={() => downloadTemplate(
                  'openvup-dd-chat-template.txt',
                  buildTxtTemplate('chat'),
                  'text/plain;charset=utf-8',
                  '日常 TXT 模板',
                )}
              >
                <Download size={12} aria-hidden="true" />下载日常 TXT 模板
              </button>
              <button
                type="button"
                class="quiet-button compact-btn"
                onClick={() => downloadTemplate(
                  'openvup-dd-song-template.txt',
                  buildTxtTemplate('song'),
                  'text/plain;charset=utf-8',
                  '唱歌应援 TXT 模板',
                )}
              >
                <Download size={12} aria-hidden="true" />下载应援 TXT 模板
              </button>
            </div>
          </div>
          <div class="library-guide-section">
            <strong>2. JSON 弹幕存档（.json，≤ 64 MiB）</strong>
            <p>支持 OpenVUP Review 单场存档（含 <code>session.roomId</code> + <code>events</code>）或 DD 多房回放（含 <code>rooms</code> + <code>events</code>），按房号导入到「本房历史弹幕」。</p>
            <div class="library-template-actions">
              <button
                type="button"
                class="quiet-button compact-btn"
                onClick={() => downloadTemplate(
                  `openvup-dd-archive-${props.roomId}.json`,
                  buildArchiveExample(props.roomId, props.host),
                  'application/json;charset=utf-8',
                  'JSON 存档示例',
                )}
              >
                <Download size={12} aria-hidden="true" />下载本房 JSON 示例
              </button>
            </div>
          </div>
        </div>
      </Show>
      <p class="library-hint">
        {source() === 'archive'
          ? 'JSON 按房号载入历史原文。TXT 会替换日常模板。'
          : `${source() === 'auto' ? (audioCue() === 'song' ? '本房音频出现歌声 · ' : chatCue() ? '近期出现唱歌应援弹幕 · ' : '当前为日常场景 · ') : ''}TXT 每行一句，替换${scene() === 'song' ? '应援' : '日常'}模板。支持 {主播}、{关键词}、{歌名}、{应援表情}。`}
      </p>
      <Show when={source() === 'auto' && audioCue() === 'unavailable'}>
        <p class="library-hint">音频识别暂不可用，继续参考本房弹幕。</p>
      </Show>
      <Show when={source() !== 'archive'}>
        <div class="wheel-grid library-fields">
          <label>
            本房关键词
            <input
              value={keyword()}
              maxlength={80}
              placeholder="填入后替换 {关键词}"
              onInput={e => {
                const value = e.currentTarget.value
                setKeyword(value)
                saveSetting(props.roomId + ':keyword', value)
              }}
            />
          </label>
          <label>
            本房歌名
            <input
              value={songName()}
              maxlength={80}
              placeholder="填入后替换 {歌名}"
              onInput={e => {
                const value = e.currentTarget.value
                setSongName(value)
                saveSetting(props.roomId + ':song', value)
              }}
            />
          </label>
        </div>
      </Show>
      <Show when={source() !== 'archive' && stickers().length > 0}>
        <div class="wheel-field library-emote-field">
          <ChoiceSelect
            label={isReplayStickerMode() ? '本地回放应援表情（仅本地预览与回显，非本房已解锁）' : '本房应援表情'}
            labelClass="library-emote-label"
            ariaLabel={isReplayStickerMode() ? '本地回放应援表情' : '本房应援表情'}
            value={sticker()?.unique ?? 'text'}
            options={[
              { value: 'text', label: '通用文字 [打call]' },
              ...stickers().map(item => ({ value: item.unique, label: item.token })),
            ]}
            onChange={value => {
              setStickerId(value)
              saveSetting(props.roomId + ':sticker', value)
            }}
          />
          <div class="library-emote-strip" role="group" aria-label="选择应援表情图" data-testid="library-emote-strip">
            <For each={stickers()} keyed={item => item.unique}>
              {item => {
                const url = createMemo(() => emoteUrl(item().url))
                const active = createMemo(() => sticker()?.unique === item().unique)
                return (
                  <Show when={url()}>
                    {src => (
                      <button
                        type="button"
                        class={['library-emote-thumb', { 'is-selected': active() }]}
                        aria-pressed={active() ? 'true' : 'false'}
                        aria-label={`选择应援表情 ${item().token}`}
                        title={isReplayStickerMode() ? `本地回放图 ${item().token}` : item().token}
                        onClick={() => {
                          setStickerId(item().unique)
                          saveSetting(props.roomId + ':sticker', item().unique)
                        }}
                      >
                        <img src={src()} alt="" referrerpolicy="no-referrer" />
                      </button>
                    )}
                  </Show>
                )
              }}
            </For>
          </div>
        </div>
      </Show>
      <Show when={notice()}>
        <p class="library-hint" role="status">{notice()}</p>
      </Show>
      <Show when={previewResetKey()} keyed>
        <LibraryPreview
          lines={lines() ?? []}
          archive={source() === 'archive'}
          playing={playing()}
          setPlaying={setPlaying}
          seconds={seconds()}
          setSeconds={setSeconds}
          host={props.host}
          sticker={sticker()}
          keyword={keyword()}
          songName={songName()}
          maxLength={props.maxLength}
          sending={props.sending}
          onDraft={props.onDraft}
          onApplyToWheel={props.onApplyToWheel}
          onNotice={setNotice}
        />
      </Show>
    </section>
  )
}

function LibraryPreview(props: {
  lines: string[]
  archive: boolean
  sticker?: RoomEmoteItem
  host: string
  keyword: string
  songName: string
  maxLength: number
  sending: boolean
  onDraft: (line: string, emote?: RoomEmoteItem) => void
  onApplyToWheel?: (lines: string[], skippedMissing: number) => void
  onNotice: (message: string) => void
  playing: boolean
  setPlaying: (value: boolean) => void
  seconds: number
  setSeconds: (value: number) => void
}) {
  const [index, setIndex] = createSignal(0)

  createEffect(
    () => ({ playing: props.playing, seconds: props.seconds, currentIndex: index(), length: props.lines.length }),
    ({ playing, seconds, currentIndex, length }) => {
      if (!playing) return
      const timer = window.setTimeout(() => {
        if (currentIndex + 1 >= length) props.setPlaying(false)
        else setIndex(currentIndex + 1)
      }, seconds * 1000)
      return () => window.clearTimeout(timer)
    },
  )

  const raw = createMemo(() => props.lines[index()] ?? '')
  const filled = createMemo(() =>
    props.archive
      ? { text: raw(), missing: '' }
      : fillTemplate(raw(), { 主播: props.host, 关键词: props.keyword, 歌名: props.songName, 应援表情: props.sticker?.token ?? '[打call]' }),
  )
  const historicalImage = createMemo(() => props.archive ? archiveImage(raw()) : undefined)
  const draftSticker = createMemo(() => !props.archive && filled().text.trim() === props.sticker?.token ? props.sticker : undefined)
  const image = createMemo(() => historicalImage() || (draftSticker() ? emoteUrl(draftSticker()!.url) : undefined))
  const size = createMemo(() => codePointLength(filled().text))
  const reason = createMemo(() => {
    if (historicalImage()) return '历史图片仅供预览'
    if (filled().missing) return '请填写' + filled().missing
    if (!draftSticker() && size() > props.maxLength) return `超过弹幕字数上限（${size()}/${props.maxLength}）`
    return ''
  })

  return (
    <Show
      when={props.lines.length > 0}
      fallback={<p class="library-hint">本房词库为空，可以载入最近弹幕或导入存档。</p>}
    >
      <div class="library-preview">
        <div class="library-pager">
          <span data-testid="library-position">第 {index() + 1} / {props.lines.length} 条</span>
          <button
            type="button"
            class="icon-button"
            aria-label="上一条词句"
            disabled={props.playing || index() === 0}
            onClick={() => setIndex(i => i - 1)}
          >
            <ChevronLeft size={15} />
          </button>
          <button
            type="button"
            class="icon-button"
            aria-label="下一条词句"
            disabled={props.playing || index() + 1 === props.lines.length}
            onClick={() => setIndex(i => i + 1)}
          >
            <ChevronRight size={15} />
          </button>
        </div>
        <p class="library-line" data-testid="library-line">
          <Show when={image()} fallback={filled().text}>
            {src => <img src={src()} referrerpolicy="no-referrer" alt={draftSticker()?.token ?? '历史弹幕表情'} />}
          </Show>
        </p>
        <Show when={reason()}>
          <p class="library-hint">{reason()}</p>
        </Show>
        <div class="library-actions">
          <ChoiceSelect
            ariaLabel="本地排练间隔"
            value={String(props.seconds)}
            options={rehearsalIntervals}
            onChange={value => props.setSeconds(Number(value))}
          />
          <button
            class={props.playing ? 'wheel-stop-btn library-stop-btn' : 'quiet-button compact-btn'}
            type="button"
            onClick={() => {
              if (!props.playing && index() === props.lines.length - 1) setIndex(0)
              props.setPlaying(!props.playing)
            }}
          >
            {props.playing ? '停止排练' : '本地排练'}
          </button>
          <Show when={props.onApplyToWheel}>
            {apply => (
              <button
                class="quiet-button compact-btn"
                type="button"
                disabled={props.playing || !props.lines.length}
                onClick={() => {
                  const result = resolveWheelLinesFromLibrary({
                    lines: props.lines,
                    archive: props.archive,
                    variables: {
                      主播: props.host,
                      关键词: props.keyword,
                      歌名: props.songName,
                      应援表情: props.sticker?.token ?? '[打call]',
                    },
                  })
                  if (!result.lines.length) {
                    if (result.missingVars.length) {
                      props.onNotice(`请先填写${result.missingVars.join('、')}后再同步到独轮车。`)
                    } else if (result.skippedImages > 0) {
                      props.onNotice('当前词库没有可同步的文本词条（已跳过历史图片）。')
                    } else {
                      props.onNotice('当前词库没有可同步的文本词条。')
                    }
                    return
                  }
                  apply()(result.lines, result.skippedMissing)
                }}
              >
                同步到独轮车
              </button>
            )}
          </Show>
          <button
            class="add-button"
            type="button"
            disabled={props.playing || props.sending || !!reason()}
            onClick={() => props.onDraft(filled().text, draftSticker())}
          >
            带入发送框
          </button>
        </div>
      </div>
    </Show>
  )
}
