import { createMemo, createSignal, onCleanup, onSettled, type Accessor } from 'solid-js'
import type { Anchor } from './anchor-search.ts'
import { primeAnchorAvatars } from './avatar-cache.ts'
import { clearEmoteCache } from './danmaku-send.ts'
import {
  desktopFollowingsKey,
  desktopSessionKey,
  getDesktopAccountBridge,
  isPendingDesktopPhase,
  onDesktopStatusCheckRequest,
  parseDesktopAccountList,
  parseDesktopAccountStatus,
  parseDesktopFollowings,
  sanitizeDesktopMessage,
  supportsDesktopAccountPicker,
  supportsDesktopDanmakuSend,
  type DesktopAccountIdentity,
  type DesktopAccountStatus,
} from './desktop-account.ts'
import type { FollowState } from './use-followed-anchors.ts'

const defaultFastPollMs = 500
const defaultReadyPollMs = 15_000
const defaultPostActionFastWindowMs = 2500
const defaultStaleRefreshCooldownMs = 60_000
const defaultCheckHintDebounceMs = 300

export type UseDesktopAccountOptions = {
  fastPollMs?: number
  readyPollMs?: number
  postActionFastWindowMs?: number
  staleRefreshCooldownMs?: number
  checkHintDebounceMs?: number
  now?: () => number
}

export type DesktopAccountController = {
  available: boolean
  sendSupported: boolean
  pickerSupported: boolean
  status: Accessor<DesktopAccountStatus | null>
  followings: Accessor<FollowState | undefined>
  busy: Accessor<boolean>
  ready: Accessor<boolean>
  sendAuthorized: Accessor<boolean>
  sendAuthError: Accessor<string | null>
  sessionKey: Accessor<string>
  sessionRevision: Accessor<number>
  authorize: () => Promise<void>
  refresh: () => Promise<void>
  refreshIfStale: () => Promise<void>
  forget: () => Promise<void>
  setSendAuthorization: (enabled: boolean) => Promise<void>
  listAccounts: () => Promise<DesktopAccountIdentity[]>
  selectAccount: (uid: string) => Promise<void>
  addAccount: () => Promise<void>
  checkStatus: () => void
}

function followStateForNonReady(status: DesktopAccountStatus): FollowState {
  switch (status.phase) {
    case 'checking':
    case 'authorizing':
      return { status: 'loading', anchors: [] }
    case 'expired':
      return { status: 'signed-out', anchors: [] }
    case 'error':
      return { status: 'error', anchors: [] }
    case 'idle':
    case 'revoking':
    default:
      return { status: 'permission', anchors: [] }
  }
}

function isFollowingsLoading(status: DesktopAccountStatus | null, currentFollow: FollowState | undefined): boolean {
  if (!status || status.phase !== 'ready' || !status.account) return false
  if (status.followingsStatus !== undefined) {
    return status.followingsStatus === 'loading'
  }
  return currentFollow?.status === 'loading'
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

export function useDesktopAccount(options: UseDesktopAccountOptions = {}): DesktopAccountController {
  const bridge = getDesktopAccountBridge()
  if (!bridge) {
    const noop = async () => {}
    return {
      available: false,
      sendSupported: false,
      pickerSupported: false,
      status: () => null,
      followings: () => undefined,
      busy: () => false,
      ready: () => false,
      sendAuthorized: () => false,
      sendAuthError: () => null,
      sessionKey: () => '',
      sessionRevision: () => 0,
      authorize: noop,
      refresh: noop,
      refreshIfStale: noop,
      forget: noop,
      setSendAuthorization: noop,
      listAccounts: async () => [],
      selectAccount: noop,
      addAccount: noop,
      checkStatus: () => {},
    }
  }

  const fastPollMs = options.fastPollMs ?? defaultFastPollMs
  const readyPollMs = options.readyPollMs ?? defaultReadyPollMs
  const postActionFastWindowMs = options.postActionFastWindowMs ?? defaultPostActionFastWindowMs
  const staleRefreshCooldownMs = options.staleRefreshCooldownMs ?? defaultStaleRefreshCooldownMs
  const checkHintDebounceMs = options.checkHintDebounceMs ?? defaultCheckHintDebounceMs
  const now = options.now ?? (() => Date.now())

  const sendSupported = supportsDesktopDanmakuSend(bridge)
  const pickerSupported = supportsDesktopAccountPicker(bridge)
  const [status, setStatus] = createSignal<DesktopAccountStatus | null>(null)
  const [followings, setFollowings] = createSignal<FollowState | undefined>({ status: 'loading', anchors: [] })
  const [actionPending, setActionPending] = createSignal(false)
  const [sendAuthError, setSendAuthError] = createSignal<string | null>(null)
  const [sessionRevision, setSessionRevision] = createSignal(0)

  const ready = createMemo(() => {
    const current = status()
    return current?.phase === 'ready' && Boolean(current.account)
  })
  const sendAuthorized = createMemo(() => status()?.sendAuthorized === true)
  const sessionKey = createMemo(() => desktopSessionKey(status()))
  const busy = createMemo(() => actionPending() || isPendingDesktopPhase(status()))

  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let hintTimer: ReturnType<typeof setTimeout> | undefined
  let pollInFlight = false
  let repollRequested = false
  let actionInFlight = false
  let actionFastPollUntil = 0
  let lastStaleRefreshAttemptAt = 0
  let currentStatus: DesktopAccountStatus | null = null
  let lastUid: string | null = null
  let lastReadyKey = ''
  let followingsOwnerUid: string | null = null
  let followingsAppliedRevision: number | null = null
  let followingsFetchedKey = ''
  let followingsInFlightKey = ''
  let followingsRequestSeq = 0
  let listAccountsInFlight: Promise<DesktopAccountIdentity[]> | null = null

  function clearScheduledPoll() {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer)
      pollTimer = undefined
    }
  }

  function invalidateSessionCaches() {
    clearEmoteCache()
    setSessionRevision(rev => rev + 1)
  }

  function resetFollowingsTracking() {
    followingsRequestSeq += 1
    followingsOwnerUid = null
    followingsAppliedRevision = null
    followingsFetchedKey = ''
    followingsInFlightKey = ''
  }

  function sameAccountCachedAnchors(uid: string): Anchor[] {
    if (followingsOwnerUid !== uid) return []
    return followings()?.anchors ?? []
  }

  function scheduleNextPoll() {
    clearScheduledPoll()
    if (disposed) return
    const current = currentStatus
    const inFastWindow = now() < actionFastPollUntil
    const followLoading = isFollowingsLoading(current, followings())
    if (!current || isPendingDesktopPhase(current) || current.purgePending || inFastWindow || followLoading) {
      pollTimer = setTimeout(() => { void pollStatus() }, fastPollMs)
    } else if (!isDocumentHidden() && (current.phase === 'ready' || current.authorized)) {
      pollTimer = setTimeout(() => { void pollStatus() }, readyPollMs)
    }
  }

  async function loadFollowings(key: string, expectedUid: string, expectedRevision: number | undefined) {
    if (disposed || followingsFetchedKey === key || followingsInFlightKey === key) return
    const seq = ++followingsRequestSeq
    followingsInFlightKey = key
    const cached = sameAccountCachedAnchors(expectedUid)
    const currentFollow = followings()
    if (!currentFollow || currentFollow.status !== 'ready' || followingsOwnerUid !== expectedUid) {
      setFollowings({ status: 'loading', anchors: cached })
      if (cached.length > 0) followingsOwnerUid = expectedUid
    } else if (currentStatus?.followingsStatus === 'loading') {
      setFollowings({ status: 'loading', anchors: cached })
    }
    try {
      const raw = await bridge!.followings()
      if (disposed || seq !== followingsRequestSeq) return
      if (!lastReadyKey || lastUid !== expectedUid) return
      const parsed = parseDesktopFollowings(raw)
      if (parsed.uid !== undefined && parsed.uid !== null && parsed.uid !== expectedUid) return
      if (
        parsed.revision !== undefined
        && followingsOwnerUid === expectedUid
        && followingsAppliedRevision !== null
        && parsed.revision < followingsAppliedRevision
      ) {
        return
      }
      if (
        expectedRevision !== undefined
        && parsed.revision !== undefined
        && parsed.revision < expectedRevision
      ) {
        return
      }

      const resolvedKey = parsed.revision !== undefined
        ? `${expectedUid}:rev:${parsed.revision}`
        : key

      if (parsed.status === 'ready') {
        followingsOwnerUid = expectedUid
        if (parsed.revision !== undefined) followingsAppliedRevision = parsed.revision
        followingsFetchedKey = resolvedKey
        primeAnchorAvatars(parsed.anchors)
        setFollowings({ status: 'ready', anchors: parsed.anchors })
        if (currentStatus?.followingsStatus === 'loading') {
          void pollStatus()
        }
      } else if (parsed.status === 'loading') {
        const preserved = parsed.anchors.length > 0 ? parsed.anchors : sameAccountCachedAnchors(expectedUid)
        followingsOwnerUid = expectedUid
        if (parsed.revision !== undefined) {
          followingsAppliedRevision = parsed.revision
          followingsFetchedKey = resolvedKey
        }
        if (preserved.length > 0) primeAnchorAvatars(preserved)
        setFollowings({ status: 'loading', anchors: preserved })
        scheduleNextPoll()
      } else if (parsed.status === 'error') {
        const preserved = parsed.anchors.length > 0 ? parsed.anchors : sameAccountCachedAnchors(expectedUid)
        followingsOwnerUid = expectedUid
        if (parsed.revision !== undefined) {
          followingsAppliedRevision = parsed.revision
          followingsFetchedKey = resolvedKey
        }
        if (preserved.length > 0) primeAnchorAvatars(preserved)
        setFollowings({ status: 'error', anchors: preserved })
      } else {
        followingsOwnerUid = null
        followingsAppliedRevision = null
        if (parsed.revision !== undefined) followingsFetchedKey = resolvedKey
        setFollowings({ status: parsed.status, anchors: [] })
        if (parsed.status === 'signed-out') {
          void pollStatus()
        }
      }
    } catch {
      if (!disposed && seq === followingsRequestSeq && lastReadyKey && lastUid === expectedUid) {
        const preserved = sameAccountCachedAnchors(expectedUid)
        setFollowings({ status: 'error', anchors: preserved })
      }
    } finally {
      if (followingsInFlightKey === key) {
        followingsInFlightKey = ''
      }
    }
  }

  function applyStatus(next: DesktopAccountStatus) {
    const previous = currentStatus
    currentStatus = next
    setStatus(next)

    if (
      previous
      && isPendingDesktopPhase(previous)
      && !isPendingDesktopPhase(next)
      && !next.purgePending
      && next.followingsStatus !== 'loading'
    ) {
      actionFastPollUntil = 0
    }

    const nextKey = desktopSessionKey(next)
    const nextFollowKey = desktopFollowingsKey(next)
    const nextUid = nextKey ? (next.account?.uid ?? null) : null
    const accountSwitched = lastUid !== null && nextUid !== null && lastUid !== nextUid
    const leftReady = lastReadyKey !== '' && nextKey === ''
    const enteredReady = lastReadyKey === '' && nextKey !== ''
    const readySnapshotChanged = nextKey !== '' && lastReadyKey !== '' && lastReadyKey !== nextKey

    if (accountSwitched || leftReady || enteredReady) {
      invalidateSessionCaches()
    } else if (readySnapshotChanged) {
      setSessionRevision(rev => rev + 1)
    }

    if (!nextKey || !nextUid) {
      lastReadyKey = ''
      lastStaleRefreshAttemptAt = 0
      if (next.phase !== 'checking' && next.phase !== 'authorizing') {
        lastUid = null
      }
      resetFollowingsTracking()
      setFollowings(followStateForNonReady(next))
      return
    }

    lastUid = nextUid
    lastReadyKey = nextKey
    if (accountSwitched) {
      lastStaleRefreshAttemptAt = 0
      resetFollowingsTracking()
      setFollowings({ status: 'loading', anchors: [] })
    }
    if (followingsFetchedKey !== nextFollowKey && followingsInFlightKey !== nextFollowKey) {
      void loadFollowings(nextFollowKey, nextUid, next.followingsRevision)
    }
  }

  async function pollStatus() {
    if (disposed) return
    if (pollInFlight) {
      repollRequested = true
      return
    }
    clearScheduledPoll()
    pollInFlight = true
    try {
      const raw = await bridge!.status()
      if (disposed) return
      const parsed = parseDesktopAccountStatus(raw)
      if (parsed) applyStatus(parsed)
    } catch {
      // Transient bridge read failure leaves the last known state and retries on next poll/focus.
    } finally {
      pollInFlight = false
      if (disposed) return
      if (repollRequested) {
        repollRequested = false
        void pollStatus()
      } else {
        scheduleNextPoll()
      }
    }
  }

  function requestStatusCheck() {
    if (disposed || hintTimer !== undefined) return
    hintTimer = setTimeout(() => {
      hintTimer = undefined
      if (!disposed) void pollStatus()
    }, checkHintDebounceMs)
  }

  async function refreshIfStale() {
    if (disposed || actionInFlight) return
    const current = currentStatus
    if (!current || current.phase !== 'ready' || !current.account || current.purgePending) {
      void pollStatus()
      return
    }
    if (isFollowingsLoading(current, followings())) {
      void pollStatus()
      return
    }
    if (typeof bridge!.refreshIfStale !== 'function') {
      // Legacy bridge: check status without triggering a destructive full refresh or re-auth.
      void pollStatus()
      return
    }
    const currentTime = now()
    const lastFreshAt = current.followingsUpdatedAt ?? current.updatedAt ?? 0
    if (
      currentTime - lastStaleRefreshAttemptAt < staleRefreshCooldownMs
      || (lastFreshAt > 0 && currentTime - lastFreshAt < staleRefreshCooldownMs)
    ) {
      void pollStatus()
      return
    }
    lastStaleRefreshAttemptAt = currentTime
    try {
      await bridge!.refreshIfStale()
    } catch {
      // Errors are reflected by the subsequent native status poll.
    } finally {
      if (!disposed) {
        actionFastPollUntil = now() + postActionFastWindowMs
        void pollStatus()
      }
    }
  }

  async function runAction(kind: 'authorize' | 'refresh' | 'forget') {
    if (disposed || actionInFlight) return
    const current = currentStatus
    if (kind === 'authorize' || kind === 'refresh') {
      if (current?.purgePending || isPendingDesktopPhase(current)) return
    } else if (current?.phase === 'revoking') {
      return
    }

    actionInFlight = true
    setActionPending(true)
    setSendAuthError(null)
    if (kind === 'refresh') {
      lastStaleRefreshAttemptAt = now()
    }
    if (kind === 'forget') {
      lastUid = null
      lastReadyKey = ''
      lastStaleRefreshAttemptAt = 0
      resetFollowingsTracking()
      setFollowings({ status: 'permission', anchors: [] })
      invalidateSessionCaches()
    }
    try {
      if (kind === 'authorize') await bridge!.authorize()
      else if (kind === 'refresh') await bridge!.refresh()
      else await bridge!.forget()
    } catch {
      // Errors are reflected by the subsequent native status poll.
    } finally {
      if (!disposed) {
        actionFastPollUntil = now() + postActionFastWindowMs
        await pollStatus()
      }
      actionInFlight = false
      if (!disposed) setActionPending(false)
    }
  }

  async function setSendAuthorization(enabled: boolean) {
    if (disposed || actionInFlight || !sendSupported || typeof bridge!.setSendAuthorization !== 'function') return
    const current = currentStatus
    if (enabled) {
      if (!current || current.phase !== 'ready' || !current.account || current.purgePending) return
    } else if (!current || isPendingDesktopPhase(current) || current.purgePending) {
      return
    }

    actionInFlight = true
    setActionPending(true)
    setSendAuthError(null)
    try {
      await bridge!.setSendAuthorization(enabled)
    } catch (error) {
      if (!disposed) {
        const message = sanitizeDesktopMessage(error instanceof Error ? error.message : error)
        setSendAuthError(message ?? '无法更新本机弹幕发送授权，请稍后重试。')
      }
    } finally {
      if (!disposed) {
        actionFastPollUntil = now() + postActionFastWindowMs
        await pollStatus()
      }
      actionInFlight = false
      if (!disposed) setActionPending(false)
    }
  }

  onCleanup(() => {
    disposed = true
    clearScheduledPoll()
    if (hintTimer !== undefined) {
      clearTimeout(hintTimer)
      hintTimer = undefined
    }
  })

  onSettled(() => {
    const onFocus = () => { void pollStatus() }
    const onVisibility = () => {
      if (!isDocumentHidden()) void pollStatus()
      else clearScheduledPoll()
    }
    const unsubscribeHint = onDesktopStatusCheckRequest(requestStatusCheck)
    window.addEventListener('focus', onFocus)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    void pollStatus()
    return () => {
      disposed = true
      clearScheduledPoll()
      if (hintTimer !== undefined) {
        clearTimeout(hintTimer)
        hintTimer = undefined
      }
      unsubscribeHint()
      window.removeEventListener('focus', onFocus)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  })

  async function listAccounts(): Promise<DesktopAccountIdentity[]> {
    if (disposed || !pickerSupported || typeof bridge!.listAccounts !== 'function') return []
    if (listAccountsInFlight) return listAccountsInFlight
    const pending = bridge!.listAccounts()
      .then(raw => parseDesktopAccountList(raw))
      .finally(() => {
        if (listAccountsInFlight === pending) listAccountsInFlight = null
      })
    listAccountsInFlight = pending
    return pending
  }

  async function selectAccount(uid: string): Promise<void> {
    if (disposed || !pickerSupported || typeof bridge!.selectAccount !== 'function') return
    await bridge!.selectAccount(uid)
    if (!disposed) {
      actionFastPollUntil = now() + postActionFastWindowMs
      void pollStatus()
    }
  }

  async function addAccount(): Promise<void> {
    if (disposed || !pickerSupported || typeof bridge!.addAccount !== 'function') return
    await bridge!.addAccount()
    if (!disposed) {
      actionFastPollUntil = now() + postActionFastWindowMs
      void pollStatus()
    }
  }

  return {
    available: true,
    sendSupported,
    pickerSupported,
    status,
    followings,
    busy,
    ready,
    sendAuthorized,
    sendAuthError,
    sessionKey,
    sessionRevision,
    authorize: () => runAction('authorize'),
    refresh: () => runAction('refresh'),
    refreshIfStale,
    forget: () => runAction('forget'),
    setSendAuthorization,
    listAccounts,
    selectAccount,
    addAccount,
    checkStatus: () => { void pollStatus() },
  }
}
