import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import { DialogClose, type DialogFinalFocus } from '@ui-sdk/solid/dialog'
import {
  Activity,
  Bell,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Grid2X2,
  Keyboard,
  MessageSquare,
  Radio,
  Volume2,
} from './icons.tsx'
import { createViewMotion } from './view-motion.ts'
import { Modal } from './Modal.tsx'

type TopicId =
  | 'live-connect'
  | 'auto-join'
  | 'layout-drag'
  | 'shortcuts'
  | 'audio-focus'
  | 'quality-diag'
  | 'danmaku-library'

type TutorialStep = {
  title: string
  detail: string
}

type TutorialTopic = {
  id: TopicId
  group: string
  title: string
  summary: string
  steps: TutorialStep[]
  tip: string
  docRef?: string
}

const tutorialGroups: { label: string; topics: TopicId[] }[] = [
  { label: '快速上手', topics: ['live-connect', 'auto-join'] },
  { label: '观看台排布', topics: ['layout-drag', 'shortcuts'] },
  { label: '互动与诊断', topics: ['audio-focus', 'quality-diag', 'danmaku-library'] },
]

const tutorialTopics: TutorialTopic[] = [
  {
    id: 'live-connect',
    group: '快速上手',
    title: '接入直播与添加源',
    summary: '一键优先接入已关注的在播直播间，或通过搜索、多选批量添加和粘贴链接自由组合最多 32 路画面。',
    steps: [
      {
        title: '优先接入关注列表',
        detail: '点击顶部「接入 16 路直播」时，会优先接入关注列表中正在开播的主播；不足 16 路或未同步关注时，自动用公开在播频道补齐。',
      },
      {
        title: '搜索与手动刷新关注',
        detail: '点击「添加直播源」打开选房窗口。输入框为空时会优先展示已关注主播，随时可点「同步关注」手动刷新最新开播状态。',
      },
      {
        title: '按住 Ctrl / ⌘ 批量添加',
        detail: '在关注或搜索结果列表中，按住 Ctrl（Windows）或 ⌘（macOS）连续点选多个直播间，或点击行内勾选框，再点「批量添加」一次全部上墙。',
      },
    ],
    tip: '也支持直接粘贴 B 站直播分享文案、纯数字房号或跨域可读的 HTTPS HLS（.m3u8）播放地址。',
    docRef: 'docs/user-guide.md',
  },
  {
    id: 'auto-join',
    group: '快速上手',
    title: '关注同步与开播自动加入',
    summary: '授权扩展同步关注名单后，可勾选指定主播在开播时自动上墙，下播自动释放槽位，同时完整保留你手动添加的画面。',
    steps: [
      {
        title: '打开配置入口',
        detail: '可在右侧「观看控制」面板直接点击醒目的「配置开播自动加入」按钮，或在「添加直播源」弹窗顶部直接进入。',
      },
      {
        title: '按头像与开播状态筛选勾选',
        detail: '面板按头像、主播名和「直播中 / 未开播」清晰列出关注主播，支持按「全部 / 直播中 / 已勾选」快速筛选并拨动右侧开关。',
      },
      {
        title: '安全轮换与断流恢复',
        detail: '初始默认全不勾选；满员时仅轮换最早自动加入的房间，手动添加的房间始终保留。切回前台或单路断流时仅刷新受影响的流。',
      },
    ],
    tip: '确认自动加入名单后页面会持续监听开播状态，不需要手动反复刷新整个网页。',
    docRef: 'docs/user-guide.md',
  },
  {
    id: 'layout-drag',
    group: '观看台排布',
    title: '拖拽换位与多焦点排布',
    summary: '支持贴手拖拽换位、1+4 五房满高排布、双/多主焦点同屏对照，以及按画面绝对像素自动决定是否展示弹幕。',
    steps: [
      {
        title: '1:1 贴手拖拽换位',
        detail: '左键按住任意画面或标题栏拖动，拖到另一格看到「松手换位」提示后放开即可交换；拖到空白处或按 Esc 平滑放回。',
      },
      {
        title: '5 房单焦点与多焦点同屏',
        detail: '双击画面或点放大按钮固定为主焦点。5 个直播间单焦点时，右侧 4 个副画面会自动紧凑缩放并上下铺满右侧高度；点图钉可继续加入主焦点。顶栏可切换排布，打开下拉菜单可重置比例。拖动画面间的分隔线或聚焦后按方向键可微调比例。',
      },
      {
        title: '自由调比例与像素弹幕判定',
        detail: '拖动主舞台与侧栏/下栏之间的分隔条可自由调节比例（双击恢复默认）。每个格子的单房弹幕会根据实际渲染像素决定是否显示，避免小窗被弹幕遮挡。',
      },
    ],
    tip: '等大视图下按住 ⌘ / Ctrl 点选多个画面，可在浮动操作栏一键「同屏聚焦」。',
    docRef: 'docs/user-guide.md',
  },
  {
    id: 'shortcuts',
    group: '观看台排布',
    title: '快捷键速查',
    summary: '全套快捷键与顶栏、侧栏和画布方位一一对应，看播时无需反复找按钮即可切布局、控音、发弹幕与速查。',
    steps: [
      {
        title: '网格布局与焦点导航（顶栏左翼 & 视频墙）',
        detail: '巡航墙下按数字键 0 / 1 / 2 / 3 / 4 / 5 直接切换 自动 / 1 / 4 / 8 / 16 / 32 格布局；用 ↑ ↓ ← → 预览焦点并按 Enter 固定，按 ⌥↑ / ⌥↓（Alt+↑/↓）跳往高能房间，随时按 Esc 逐级退出并复位。',
      },
      {
        title: '高频实时互动（顶栏中轴 & 右翼互动轨）',
        detail: '按 ⌘K（macOS）或 Ctrl+K（Windows）打开全局速查舱；按 A 切换声音总开关，按 D 开关滚动弹幕浮层，按 / 唤出底部发弹幕·表情栏，按 M 对当前焦点房快速高光打点。',
      },
      {
        title: '单房工坊、来源与右侧控制舱',
        detail: '按 ⌥S（Alt+S）在「观看墙 ⇄ 单房工坊」间零断流切换，工坊内按 [ / ] 秒切房间；按 L 打开直播来源管理面板，按 ⌘\\（Ctrl+\\）展开或收起右侧观看控制舱，按 ? 打开本快捷键教程。',
      },
      {
        title: '即时重放快切与跨房盲抓',
        detail: '观看墙按 C 标记最近 30 秒可用缓冲，无缓冲时仅记录时间。工坊「快切」可调整缓冲路数和磁盘预算。工坊内按 C 或 I / O 就地展开即时重放钳柄轴，按 Space 播放暂停、R 循环试看、← / → 步进、1–9 同轴切多源机位、E 或 ⌘↵（Ctrl+Enter）秒出 .mp4 / .mov，按 Esc 返回 LIVE。',
      },
    ],
    tip: '当光标处于输入框、搜索框或弹窗内时，单键快捷键会自动让路，避免误触发（⌘K、⌘\\ 与 Esc 除外）。',
  },
  {
    id: 'audio-focus',
    group: '互动与诊断',
    title: '声音混音与自动焦点',
    summary: '提供「跟随焦点」和「多路混音」双模式，支持人声左右耳声道分离、手动声道指定与语音弹幕自动切焦点。',
    steps: [
      {
        title: '开启声音与选择模式',
        detail: '点击右侧「开启声音」解锁浏览器 Web Audio。「跟随焦点」默认开启悬停预听，焦点主播居中更响，背景声线自动分置左右耳。',
      },
      {
        title: '多路混音与手动声道',
        detail: '切到「多路混音」后可勾选任意多路同时收听，逐路调节音量与左 / 中 / 右声道；在「跟随焦点」中也可展开「手动声道分配」固定某路位置。',
      },
      {
        title: '自动焦点（语音与弹幕）',
        detail: '开启「自动焦点」后，系统会结合人声活跃度与弹幕突增自动发现精彩瞬间；任何手动点击聚焦始终拥有最高优先级。',
      },
    ],
    tip: '画面右下角工具栏的静音按钮在跟随焦点与多路混音模式下均即时生效。',
  },
  {
    id: 'quality-diag',
    group: '互动与诊断',
    title: '画质控制与播放诊断',
    summary: '自适应画质综合考虑窗口尺寸、网络吞吐、解码掉帧与渲染帧时；可逐路指定清晰度或查看本机实测性能表。',
    steps: [
      {
        title: '自适应 vs 全部原画',
        detail: '「自适应」按每个画面的实际像素尺寸与本机负载动态选档；「全部原画」让所有直播间依次切到各自当前可用的最高画质。',
      },
      {
        title: '逐房间画质与实际状态',
        detail: '展开「逐房间画质」可单独指定某房档位，下方同步显示「实际画质 → 目标画质」以及当前选档原因（按窗口 / 手动 / 负载降档）。',
      },
      {
        title: '播放诊断与本机性能评估',
        detail: '开启「播放诊断」会在画面顶部显示连接状态、解码掉帧与阻塞原因，展开「本机性能评估」可按播放路数对照网络、解码和渲染负载。',
      },
    ],
    tip: '在「屏幕与视距」中填入显示器对角线英寸与观看距离，可让自适应画质更贴合肉眼清晰度需求。',
  },
  {
    id: 'danmaku-library',
    group: '互动与诊断',
    title: '弹幕、醒目留言与词库',
    summary: '在「弹幕与事件」里点「醒目留言」查看历史。卡片和房间回溯条默认隐藏，开启后可调整不透明度。单房间滚动醒目留言单独设置。',
    steps: [
      {
        title: '滚动弹幕与独立 DD 弹幕事件机',
        detail: '等大视图下默认合并各房间弹幕，关闭「显示跨画面弹幕」后各格只显示本房间弹幕；固定主焦点或进入单房工坊后主画面仅显示本房弹幕与表情。点顶栏「更多功能与帮助」中的「副屏三栏弹幕事件机」可打开三栏独立 DD 弹幕事件机，与主观看台实时双向同步焦点。',
      },
      {
        title: '词库模板下载与文件导入',
        detail: '点顶部「发弹幕」→ 循环图标打开「独轮车」→ 切到「词库」并点「词库配置…」，点「格式与模板」即可一键下载标准 TXT 模板或 JSON 存档示例，编辑后点「导入文件」导入。',
      },
      {
        title: '本房关键词、歌名与应援表情',
        detail: '在词库中填写「本房关键词」与「本房歌名」会自动替换模板中的 {关键词} 和 {歌名}（按房间独立保存），排练满意后点「带入发送框」再手动发送。',
      },
    ],
    tip: '完整的用户点选图文说明已收录在仓库 docs/danmaku-library-guide.md 中，可直接查阅每一步细节。',
    docRef: 'docs/danmaku-library-guide.md',
  },
]

function TopicIcon(props: { id: TopicId }) {
  return (
    <Switch fallback={<BookOpen size={14} aria-hidden="true" />}>
      <Match when={props.id === 'live-connect'}><Radio size={14} aria-hidden="true" /></Match>
      <Match when={props.id === 'auto-join'}><Bell size={14} aria-hidden="true" /></Match>
      <Match when={props.id === 'layout-drag'}><Grid2X2 size={14} aria-hidden="true" /></Match>
      <Match when={props.id === 'shortcuts'}><Keyboard size={14} aria-hidden="true" /></Match>
      <Match when={props.id === 'audio-focus'}><Volume2 size={14} aria-hidden="true" /></Match>
      <Match when={props.id === 'quality-diag'}><Activity size={14} aria-hidden="true" /></Match>
      <Match when={props.id === 'danmaku-library'}><MessageSquare size={14} aria-hidden="true" /></Match>
    </Switch>
  )
}

function TopicVisual(props: { id: TopicId }) {
  return (
    <div class="tutorial-visual" aria-hidden="true">
      <Switch>
        <Match when={props.id === 'live-connect'}>
          <div class="tv-scene tv-connect">
            <div class="tv-pill-row">
              <span class="tv-pill is-accent">关注在播 ×6</span>
              <span class="tv-arrow">→</span>
              <span class="tv-pill">公开补齐 ×10</span>
              <span class="tv-arrow">→</span>
              <span class="tv-pill is-live">16 路就绪</span>
            </div>
            <div class="tv-batch-row">
              <span class="tv-kbd">Ctrl / ⌘ + 点击</span>
              <span class="tv-mini-card is-picked">主播 A ✓</span>
              <span class="tv-mini-card is-picked">主播 B ✓</span>
              <span class="tv-mini-card">主播 C</span>
              <span class="tv-action-tag">批量添加 (2)</span>
            </div>
          </div>
        </Match>
        <Match when={props.id === 'auto-join'}>
          <div class="tv-scene tv-autojoin">
            <div class="tv-aj-row is-on">
              <span class="tv-avatar is-a">堇</span>
              <span class="tv-aj-meta">
                <strong>枝堇Sumire</strong>
                <small class="tv-badge-live">直播中</small>
              </span>
              <span class="tv-switch is-on"><i /></span>
            </div>
            <div class="tv-aj-row">
              <span class="tv-avatar is-b">理</span>
              <span class="tv-aj-meta">
                <strong>三理</strong>
                <small class="tv-badge-off">未开播</small>
              </span>
              <span class="tv-switch"><i /></span>
            </div>
          </div>
        </Match>
        <Match when={props.id === 'layout-drag'}>
          <div class="tv-scene tv-layout-5">
            <div class="tv-stage-main">
              <span>主焦点 · 大屏显示弹幕</span>
              <div class="tv-danmaku-bar" />
            </div>
            <div class="tv-rail-4">
              <span>副 1</span>
              <span>副 2</span>
              <span>副 3</span>
              <span>副 4</span>
            </div>
          </div>
        </Match>
        <Match when={props.id === 'shortcuts'}>
          <div class="tv-scene tv-keys">
            <div class="tv-key-group"><kbd>↑</kbd><kbd>↓</kbd><kbd>←</kbd><kbd>→</kbd><span>移动预览</span></div>
            <div class="tv-key-group"><kbd>Enter</kbd><span>固定焦点</span></div>
            <div class="tv-key-group"><kbd>Esc</kbd><span>恢复等大</span></div>
            <div class="tv-key-group"><kbd>⌘K / Ctrl+K</kbd><span>大海捞针</span></div>
            <div class="tv-key-group"><kbd>M</kbd><span>高光打点</span></div>
            <div class="tv-key-group"><kbd>/</kbd><span>发弹幕</span></div>
          </div>
        </Match>
        <Match when={props.id === 'audio-focus'}>
          <div class="tv-scene tv-audio">
            <span class="tv-channel">左耳 · 副房 1</span>
            <span class="tv-channel is-center">居中主声 · 焦点主播</span>
            <span class="tv-channel">右耳 · 副房 2</span>
          </div>
        </Match>
        <Match when={props.id === 'quality-diag'}>
          <div class="tv-scene tv-quality">
            <div class="tv-q-row"><span>主焦点</span><span class="tv-q-chip is-accent">实际 原画 · 按窗口</span></div>
            <div class="tv-q-row"><span>副画面</span><span class="tv-q-chip">实际 720p · 流畅</span></div>
          </div>
        </Match>
        <Match when={props.id === 'danmaku-library'}>
          <div class="tv-scene tv-library">
            <div class="tv-lib-line">
              <code>{'{主播}'}唱《{'{歌名}'}》{'{关键词}'}</code>
            </div>
            <div class="tv-lib-arrow">↓ 实时替换并带入发送框</div>
            <div class="tv-lib-result">枝堇唱《夜航星》好耶！</div>
          </div>
        </Match>
      </Switch>
    </div>
  )
}

export function TutorialModal(props: {
  open: boolean
  onDismiss: () => void
  finalFocus?: DialogFinalFocus
}) {
  const [activeId, setActiveId] = createSignal<TopicId>('live-connect')
  const topicById = new Map(tutorialTopics.map(topic => [topic.id, topic]))

  const currentIndex = createMemo(() => tutorialTopics.findIndex(topic => topic.id === activeId()))
  let article: HTMLElement | undefined
  createViewMotion(currentIndex, () => {
    if (article) article.scrollTop = 0
    return article
  }, 'Y')
  const currentTopic = createMemo(() => tutorialTopics[currentIndex()] ?? tutorialTopics[0])
  const prevTopic = createMemo(() => tutorialTopics[currentIndex() - 1])
  const nextTopic = createMemo(() => tutorialTopics[currentIndex() + 1])

  return (
    <Modal
      open={props.open}
      onDismiss={props.onDismiss}
      title="操作教程"
      className="tutorial-dialog"
      initialFocus="content"
      finalFocus={props.finalFocus}
    >
      <div class="tutorial-shell">
        <nav class="tutorial-sidebar" aria-label="教程分类目录">
          <For each={tutorialGroups}>
            {group => (
              <div class="tutorial-nav-group">
                <div class="tutorial-nav-heading">{group.label}</div>
                <div class="tutorial-nav-list">
                  <For each={group.topics}>
                    {id => {
                      const topic = topicById.get(id)!
                      const isActive = createMemo(() => activeId() === id)
                      return (
                        <button
                          type="button"
                          class={['tutorial-nav-item', { 'is-active': isActive() }]}
                          aria-current={isActive() ? 'page' : undefined}
                          onClick={() => setActiveId(id)}
                        >
                          <TopicIcon id={id} />
                          <span>{topic.title}</span>
                        </button>
                      )
                    }}
                  </For>
                </div>
              </div>
            )}
          </For>
        </nav>

        <article ref={article} class="tutorial-content" aria-live="polite">
          <div class="tutorial-breadcrumb">{currentTopic().group} / {currentTopic().title}</div>
          <h3 class="tutorial-topic-title">{currentTopic().title}</h3>
          <p class="tutorial-topic-summary">{currentTopic().summary}</p>

          <TopicVisual id={currentTopic().id} />

          <ol class="tutorial-steps">
            <For each={currentTopic().steps}>
              {(step, index) => (
                <li class="tutorial-step-card">
                  <span class="tutorial-step-num">{String(index() + 1).padStart(2, '0')}</span>
                  <div class="tutorial-step-body">
                    <strong>{step.title}</strong>
                    <p>{step.detail}</p>
                  </div>
                </li>
              )}
            </For>
          </ol>

          <div class="tutorial-callout">
            <strong>提示</strong>
            <p>{currentTopic().tip}</p>
            <Show when={currentTopic().docRef}>
              {docRef => <small class="tutorial-doc-ref">完整文档：{docRef()}</small>}
            </Show>
          </div>
        </article>
      </div>

      <div class="dialog-actions tutorial-footer">
        <div class="tutorial-pager">
          <Show when={prevTopic()}>
            {prev => (
              <button
                type="button"
                class="quiet-button compact-btn"
                onClick={() => setActiveId(prev().id)}
              >
                <ChevronLeft size={13} aria-hidden="true" />{prev().title}
              </button>
            )}
          </Show>
          <Show when={nextTopic()}>
            {next => (
              <button
                type="button"
                class="quiet-button compact-btn"
                onClick={() => setActiveId(next().id)}
              >
                {next().title}<ChevronRight size={13} aria-hidden="true" />
              </button>
            )}
          </Show>
        </div>
        <DialogClose class="add-button">我知道了</DialogClose>
      </div>
    </Modal>
  )
}
