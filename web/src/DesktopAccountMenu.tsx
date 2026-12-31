import { createPanelPresence } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, Match, onSettled, Show, Switch } from 'solid-js'
import { AlertTriangle, ArrowLeftRight, ChevronDown, Loader2, LogIn, LogOut, RefreshCw, Send, UserCheck } from './icons.tsx'
import { getDesktopAccountBridge, isPendingDesktopPhase, type DesktopAccountStatus } from './desktop-account.ts'
import type { FollowState } from './use-followed-anchors.ts'

export type DesktopAccountUiProps = {
  status: DesktopAccountStatus | null
  followings: FollowState | undefined
  busy: boolean
  sendSupported?: boolean
  sendAuthError?: string | null
  pickerSupported?: boolean
  compact?: boolean
  onAuthorize: () => void
  onRefresh: () => void
  onForget: () => void
  onSetSendAuthorization?: (enabled: boolean) => void
  onOpenAccountPicker?: (opener?: HTMLElement | null) => void
}

export function DesktopAccountMenu(props: DesktopAccountUiProps) {
  const commerce = getDesktopAccountBridge()?.commerce
  const commerceNote = '打开礼物面板时会读取背包和电池余额，打开醒目留言面板时会读取余额。礼物在系统弹窗中逐笔确认，醒目留言在 DD 独立核对页确认实付后发送。'
  const [open, setOpen] = createSignal(false)
  const panel = createPanelPresence(open)
  let rootEl: HTMLDivElement | undefined
  let triggerEl: HTMLButtonElement | undefined

  const phase = createMemo(() => props.status?.phase ?? 'checking')
  const directSignIn = createMemo(
    () => !props.pickerSupported && props.status !== null && props.status.phase === 'idle' && !props.status.purgePending,
  )

  createEffect(
    () => directSignIn(),
    isDirect => {
      if (isDirect) setOpen(false)
    },
  )

  onSettled(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!open()) return
      if (rootEl && event.target instanceof Node && !rootEl.contains(event.target)) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && open()) {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
        triggerEl?.focus()
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  })

  const triggerTone = createMemo(() => {
    const current = props.status
    if (!current) return ''
    if (current.phase === 'ready') return ' is-ready'
    if (current.phase === 'expired' || current.phase === 'error' || current.purgePending) return ' is-warn'
    if (current.phase === 'checking' || current.phase === 'authorizing' || current.phase === 'revoking') return ' is-pending'
    return ''
  })

  const followSummary = createMemo(() => {
    const current = props.followings
    if (!current || current.status === 'loading') {
      return current?.anchors.length ? `正在刷新关注列表…（已缓存 ${current.anchors.length} 位）` : '正在同步关注列表…'
    }
    if (current.status === 'ready') {
      return current.anchors.length ? `已同步 ${current.anchors.length} 位关注主播` : '暂无关注主播'
    }
    if (current.status === 'signed-out') return '登录状态已失效'
    if (current.status === 'error') {
      return current.anchors.length ? `关注列表暂时读取失败（已保留 ${current.anchors.length} 位缓存）` : '关注列表暂时读取失败'
    }
    return '尚未同步关注列表'
  })

  return (
    <div ref={el => { rootEl = el }} class="desktop-account-anchor" data-agent-hidden="">
      <Show
        when={!directSignIn()}
        fallback={(
          <button
            ref={el => { triggerEl = el }}
            class="quiet-button desktop-account-trigger"
            type="button"
            disabled={props.busy}
            aria-label="本机 B站登录"
            title={commerce
              ? `默认只读同步关注、表情与登录画质。${props.sendSupported ? '发弹幕需单独授权。' : ''}${commerceNote}`
              : props.sendSupported
                ? '使用本机哔哩哔哩账号同步关注、表情与登录画质，并可按需单独开启发弹幕授权'
                : '使用本机哔哩哔哩账号只读同步关注、表情与登录画质'}
            data-testid="desktop-bili-trigger"
            onClick={() => props.onAuthorize()}
          >
            <LogIn size={13} aria-hidden="true" />
            <span>B站登录</span>
          </button>
        )}
      >
        <button
          ref={el => { triggerEl = el }}
          class={'quiet-button desktop-account-trigger' + triggerTone() + (props.compact ? ' is-compact-avatar' : '')}
          type="button"
          aria-expanded={open() ? 'true' : 'false'}
          aria-haspopup="dialog"
          aria-label="本机 B站账号"
          title={
            props.status === null ? '本机 B 站账号检测中'
              : phase() === 'ready' ? `本机 B 站：${props.status.account?.name ?? '已登录'}`
              : phase() === 'idle' ? '本机 B 站未登录'
              : '本机 B 站账号状态'
          }
          data-testid="desktop-bili-trigger"
          disabled={props.status === null}
          onClick={() => setOpen(value => !value)}
        >
          <Switch fallback={<Loader2 size={13} class="feedback-spin" aria-hidden="true" />}>
            <Match when={phase() === 'idle'}>
              <LogIn size={13} aria-hidden="true" />
            </Match>
            <Match when={phase() === 'ready'}>
              <UserCheck size={13} aria-hidden="true" />
            </Match>
            <Match when={phase() === 'expired' || phase() === 'error' || props.status?.purgePending}>
              <AlertTriangle size={13} aria-hidden="true" />
            </Match>
          </Switch>
          <span class={'desktop-account-trigger-label' + (props.compact ? ' sr-only' : '')}>
            <Switch fallback="B站同步中">
              <Match when={props.status === null}>B站检测中</Match>
              <Match when={phase() === 'idle'}>B站 · 未登录</Match>
              <Match when={phase() === 'ready'}>B站 · {props.status?.account?.name ?? '已登录'}</Match>
              <Match when={phase() === 'authorizing'}>B站登录中</Match>
              <Match when={phase() === 'revoking'}>正在撤销</Match>
              <Match when={phase() === 'expired'}>B站已过期</Match>
              <Match when={phase() === 'error'}>{props.status?.purgePending ? '待撤销 B站' : 'B站异常'}</Match>
            </Switch>
          </span>
          <Show when={props.compact} fallback={<ChevronDown size={12} aria-hidden="true" />}>
            <i class={'desktop-account-status-dot' + triggerTone()} aria-hidden="true" />
          </Show>
        </button>

        <Show when={panel.shown() && props.status}>
          {current => (
            <div
              data-dd-panel={panel.phase()} inert={panel.leaving()}
              class="desktop-account-panel"
              role="region"
              aria-label="本机 B站账号"
              data-testid="desktop-bili-panel"
            >
              <div class="desktop-account-head">
                <strong>本机 B 站账号</strong>
                <span
                  class={
                    'desktop-account-badge'
                    + (props.sendSupported && current().phase === 'ready' && current().sendAuthorized ? ' is-send-enabled' : '')
                  }
                  data-testid="desktop-account-badge"
                >
                  {props.sendSupported && current().sendAuthorized
                    ? (current().phase === 'ready' ? '可发弹幕' : '发弹幕待恢复')
                    : commerce ? '默认只读' : '仅只读'}
                </span>
              </div>

              <Show when={current().account}>
                {account => (
                  <p class="desktop-account-identity">
                    <span>{account().name}</span>
                    <small>UID {account().uid}</small>
                  </p>
                )}
              </Show>

              <p class="desktop-account-state" role="status">
                <Switch>
                  <Match when={current().phase === 'idle'}>当前未登录本机 B 站账号，可切换已有本机账号或扫码添加新账号。</Match>
                  <Match when={current().phase === 'ready'}>{followSummary()}</Match>
                  <Match when={current().phase === 'checking'}>正在检查本机 B 站登录状态并同步关注…</Match>
                  <Match when={current().phase === 'authorizing'}>请在弹出的哔哩哔哩登录窗口完成登录，完成后将自动同步。</Match>
                  <Match when={current().phase === 'revoking'}>正在清除本机哔哩哔哩登录数据…</Match>
                  <Match when={current().phase === 'expired'}>
                    {current().error ?? '哔哩哔哩登录已过期，请重新登录。'}
                  </Match>
                  <Match when={current().phase === 'error'}>
                    {current().error ?? (current().purgePending ? '尚未完成清除哔哩哔哩登录数据，请重试撤销。' : '本机 B 站状态异常，请重试。')}
                  </Match>
                </Switch>
              </p>

              <Show when={props.sendSupported && props.onSetSendAuthorization}>
                <div class="desktop-account-send" data-testid="desktop-send-auth-section">
                  <div class="desktop-account-send-head">
                    <span class="desktop-account-send-title">
                      <Send size={12} aria-hidden="true" />发弹幕授权
                    </span>
                    <span class={'desktop-account-send-pill' + (current().sendAuthorized ? ' is-on' : '')}>
                      {current().sendAuthorized ? '已开启' : '未开启'}
                    </span>
                  </div>
                  <p class="desktop-account-send-desc">
                    <Switch fallback="需本机 B 站账号登录就绪后方可开启；独立保存于当前授权账号，用于发送弹幕与独轮车定时发送。">
                      <Match when={current().phase === 'ready' && current().sendAuthorized}>
                        已为当前 B 站账号记住发送授权，可在底部面板发送文本、已解锁房间表情或启动独轮车。
                      </Match>
                      <Match when={current().phase === 'ready' && !current().sendAuthorized}>
                        当前为只读模式。单独开启后将为当前 B 站账号记住授权，支持发送弹幕与独轮车，可随时关闭。
                      </Match>
                      <Match when={current().sendAuthorized}>
                        已为当前授权账号保留发送授权；待账号恢复就绪后生效，也可立即关闭。
                      </Match>
                    </Switch>
                  </p>
                  <Show when={props.sendAuthError}>
                    {err => (
                      <p class="desktop-account-send-error" role="alert" data-testid="desktop-send-auth-error">
                        {err()}
                      </p>
                    )}
                  </Show>
                  <div class="desktop-account-send-actions">
                    <Show
                      when={current().sendAuthorized}
                      fallback={(
                        <button
                          class="add-button compact-btn"
                          type="button"
                          data-testid="desktop-send-auth-toggle"
                          disabled={
                            props.busy
                            || current().phase !== 'ready'
                            || !current().account
                            || current().purgePending
                          }
                          onClick={() => props.onSetSendAuthorization?.(true)}
                        >
                          <Send size={11} aria-hidden="true" />开启发弹幕授权
                        </button>
                      )}
                    >
                      <button
                        class="quiet-button compact-btn"
                        type="button"
                        data-testid="desktop-send-auth-toggle"
                        disabled={props.busy || isPendingDesktopPhase(current()) || current().purgePending}
                        onClick={() => props.onSetSendAuthorization?.(false)}
                      >
                        关闭发弹幕授权
                      </button>
                    </Show>
                  </div>
                </div>
              </Show>

              <p class="desktop-account-note">
                {commerce
                  ? `本机 B 站账号独立于 OpenVUP 账号，默认只读。${props.sendSupported ? '发弹幕与独轮车需单独授权。' : '不支持发弹幕。'}${commerceNote}`
                  : props.sendSupported
                    ? '独立于 OpenVUP 账号；默认仅用于关注搜索、自动加入、房间表情与登录画质，发弹幕与独轮车需上方单独开启授权。'
                    : '仅用于本机关注搜索、自动加入、房间表情与登录画质；独立于 OpenVUP 账号，不支持发弹幕。'}
              </p>

              <div class="desktop-account-actions">
                <Show when={props.pickerSupported && props.onOpenAccountPicker}>
                  <button
                    class="quiet-button compact-btn"
                    type="button"
                    data-testid="desktop-switch-account-btn"
                    onClick={() => {
                      setOpen(false)
                      props.onOpenAccountPicker?.(triggerEl)
                    }}
                  >
                    <ArrowLeftRight size={12} aria-hidden="true" />切换账号
                  </button>
                </Show>
                <Show when={current().phase === 'ready'}>
                  <button
                    class="quiet-button compact-btn"
                    type="button"
                    disabled={props.busy || props.followings?.status === 'loading' || current().followingsStatus === 'loading'}
                    onClick={() => props.onRefresh()}
                  >
                    <RefreshCw size={12} aria-hidden="true" />刷新
                  </button>
                  <button
                    class="quiet-button compact-btn"
                    type="button"
                    disabled={props.busy}
                    onClick={() => {
                      setOpen(false)
                      props.onForget()
                    }}
                  >
                    <LogOut size={12} aria-hidden="true" />撤销授权
                  </button>
                </Show>

                <Show when={current().phase === 'checking' || current().phase === 'authorizing'}>
                  <button
                    class="quiet-button compact-btn"
                    type="button"
                    onClick={() => {
                      setOpen(false)
                      props.onForget()
                    }}
                  >
                    <LogOut size={12} aria-hidden="true" />{current().phase === 'authorizing' ? '取消并撤销' : '撤销授权'}
                  </button>
                </Show>

                <Show when={current().phase === 'expired'}>
                  <button
                    class="add-button compact-btn"
                    type="button"
                    disabled={props.busy}
                    onClick={() => {
                      setOpen(false)
                      props.onAuthorize()
                    }}
                  >
                    <LogIn size={12} aria-hidden="true" />重新登录
                  </button>
                  <button
                    class="quiet-button compact-btn"
                    type="button"
                    disabled={props.busy}
                    onClick={() => {
                      setOpen(false)
                      props.onForget()
                    }}
                  >
                    <LogOut size={12} aria-hidden="true" />撤销授权
                  </button>
                </Show>

                <Show when={current().phase === 'error' && current().purgePending}>
                  <button
                    class="add-button compact-btn"
                    type="button"
                    disabled={props.busy}
                    onClick={() => {
                      setOpen(false)
                      props.onForget()
                    }}
                  >
                    <RefreshCw size={12} aria-hidden="true" />重试撤销
                  </button>
                </Show>

                <Show when={current().phase === 'error' && !current().purgePending}>
                  <Show when={current().authorized}>
                    <button
                      class="quiet-button compact-btn"
                      type="button"
                      disabled={props.busy}
                      onClick={() => props.onRefresh()}
                    >
                      <RefreshCw size={12} aria-hidden="true" />重试
                    </button>
                  </Show>
                  <button
                    class="add-button compact-btn"
                    type="button"
                    disabled={props.busy}
                    onClick={() => {
                      setOpen(false)
                      props.onAuthorize()
                    }}
                  >
                    <LogIn size={12} aria-hidden="true" />重新登录
                  </button>
                  <button
                    class="quiet-button compact-btn"
                    type="button"
                    disabled={props.busy}
                    onClick={() => {
                      setOpen(false)
                      props.onForget()
                    }}
                  >
                    <LogOut size={12} aria-hidden="true" />撤销授权
                  </button>
                </Show>
              </div>
            </div>
          )}
        </Show>
      </Show>
    </div>
  )
}
