import { createEffect, createMemo, createSignal } from 'solid-js'
import { useDanmakuSetup } from '../use-danmaku-setup.ts'
import { useFollowedAnchors } from '../use-followed-anchors.ts'
import { hasDesktopAccountPickerSeen, markDesktopAccountPickerSeen } from '../desktop-account.ts'
import { useDesktopAccount } from '../use-desktop-account.ts'
import type { DesktopAccountPickerMode } from '../DesktopAccountPickerModal.tsx'
import type { Panels } from './use-panels.ts'

export function useAccountSession(panels: Panels) {
  const { showAdd, showSources } = panels

  const { setup, access, update: updateSetup, receiveHighlightUids, saveError } = useDanmakuSetup()
  const liveAccess = createMemo(() => {
    const current = access()
    return current.mode === 'local' ? 'local' : current.user?.id
  })
  const eventIdentity = createMemo(() => {
    const current = access()
    return current.mode === 'local' ? 'local' : current.user?.id ? `account:${current.user.id}` : undefined
  })
  const desktopAccount = useDesktopAccount()
  const [accountPickerOpen, setAccountPickerOpen] = createSignal(
    desktopAccount.pickerSupported && !hasDesktopAccountPickerSeen(),
  )
  const [accountPickerMode, setAccountPickerMode] = createSignal<DesktopAccountPickerMode>('onboarding')
  const accountRefs: {
    accountPickerOpenerEl: HTMLElement | null
  } = {
    accountPickerOpenerEl: null,
  }

  function openAccountPicker(opener?: HTMLElement | null) {
    if (!desktopAccount.pickerSupported) return
    accountRefs.accountPickerOpenerEl = opener ?? null
    setAccountPickerMode('switch')
    setAccountPickerOpen(true)
  }

  function authorizeDesktopAccount(opener?: HTMLElement | null) {
    if (desktopAccount.pickerSupported) {
      const fallbackOpener = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
      openAccountPicker(opener ?? fallbackOpener)
      return
    }
    void desktopAccount.authorize()
  }

  function closeAccountPicker() {
    if (desktopAccount.pickerSupported) markDesktopAccountPickerSeen()
    setAccountPickerOpen(false)
  }
  const {
    followings: webFollowings,
    syncing: webFollowingsSyncing,
    lastSyncedAt: webFollowingsSyncedAt,
    syncFollowings: syncWebFollowings,
    refreshIfStale: refreshWebFollowingsIfStale,
  } = useFollowedAnchors(() => (desktopAccount.available ? undefined : liveAccess()))
  const followings = createMemo(() => (desktopAccount.available ? desktopAccount.followings() : webFollowings()))
  const followingsSyncing = createMemo(() => (
    desktopAccount.available
      ? (desktopAccount.busy()
        || desktopAccount.followings()?.status === 'loading'
        || desktopAccount.status()?.followingsStatus === 'loading')
      : webFollowingsSyncing()
  ))
  const followingsSyncedAt = createMemo(() => (
    desktopAccount.available
      ? (desktopAccount.status()?.followingsUpdatedAt ?? desktopAccount.status()?.updatedAt ?? undefined)
      : webFollowingsSyncedAt()
  ))
  const syncFollowings = () => {
    if (desktopAccount.available) {
      const current = desktopAccount.status()
      if (current?.purgePending) void desktopAccount.forget()
      else if (current?.authorized && current.phase !== 'expired') void desktopAccount.refresh()
      else authorizeDesktopAccount()
    } else {
      syncWebFollowings()
    }
  }
  const refreshFollowingsIfStale = () => {
    if (desktopAccount.available) {
      void desktopAccount.refreshIfStale()
    } else {
      refreshWebFollowingsIfStale()
    }
  }
  createEffect(
    () => showAdd(),
    open => {
      if (open) refreshFollowingsIfStale()
    },
  )
  createEffect(
    () => showSources(),
    open => {
      if (open) refreshFollowingsIfStale()
    },
  )
  const [dismissedDesktopNotice, setDismissedDesktopNotice] = createSignal('')
  createEffect(
    () => desktopAccount.status()?.error ?? '',
    error => {
      if (!error) setDismissedDesktopNotice('')
    },
  )

  return {
    setup, access, updateSetup, receiveHighlightUids, saveError, liveAccess, eventIdentity, desktopAccount,
    accountPickerOpen, accountPickerMode, accountRefs, openAccountPicker, authorizeDesktopAccount,
    closeAccountPicker, followings, syncFollowings, followingsSyncing, followingsSyncedAt,
    dismissedDesktopNotice, setDismissedDesktopNotice,
  }
}

export type AccountSession = ReturnType<typeof useAccountSession>
