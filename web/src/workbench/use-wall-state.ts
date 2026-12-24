import { createEffect, createMemo, createSignal, createUniqueId } from 'solid-js'
import type { DualArrangement, DualOrientation, PaneLayout as Layout } from '../panes.ts'
import type { Room } from '../RoomTile.tsx'
import type { AutoJoinWall } from '../auto-join.ts'
import { createSingleFlightSendQueue } from '../danmaku-wheel.ts'
import { fixtureBase, initialSamples, fixtures } from './room-sources.ts'
import {
  themeKey,
  mirrorLayoutKey,
  type Appearance,
  readInitialAppearance,
  readInitialMirrorLayout,
} from './workbench-settings.ts'

export function useWallState() {
  const danmakuSendQueue = createSingleFlightSendQueue()
  const [wall, setWall] = createSignal<AutoJoinWall<Room>>({
    rooms: fixtureBase ? fixtures(initialSamples) : [],
    handled: new Set(),
    order: 0,
  })
  const rooms = createMemo(() => wall().rooms)
  const roomsById = createMemo(() => {
    const map = new Map<string, Room>()
    for (const room of rooms()) map.set(room.id, room)
    return map
  })
  function setRooms(update: Room[] | ((previous: Room[]) => Room[])) {
    setWall(previous => {
      const next = typeof update === 'function' ? update(previous.rooms) : update
      return next === previous.rooms ? previous : { ...previous, rooms: next }
    })
  }

  const initialLayout: Layout = initialSamples === 32 ? 32 : 'auto'
  const [layout, setLayout] = createSignal<Layout>(initialLayout)

  const [appearance, setAppearance] = createSignal<Appearance>(readInitialAppearance())
  createEffect(
    () => appearance(),
    next => {
      document.documentElement.dataset.theme = next
      try { localStorage.setItem(themeKey, next) } catch { /* ignore */ }
    },
  )

  const [mirrorLayout, setMirrorLayout] = createSignal(readInitialMirrorLayout())
  createEffect(
    () => mirrorLayout(),
    next => {
      try {
        if (next) localStorage.setItem(mirrorLayoutKey, '1')
        else localStorage.removeItem(mirrorLayoutKey)
      } catch { /* ignore */ }
    },
  )

  const [resetVersion, setResetVersion] = createSignal(0)
  const [focus, setFocus] = createSignal<string | undefined>(undefined)
  const [lastSelectedRoom, setLastSelectedRoom] = createSignal<string | undefined>(undefined)
  const [selected, setSelected] = createSignal<string[]>([])
  const [pinned, setPinned] = createSignal<string[]>([])
  const [dualArrangement, setDualArrangement] = createSignal<DualArrangement>('auto')
  const [effectiveDualMode, setEffectiveDualMode] = createSignal<DualOrientation>('columns')
  const [hover, setHover] = createSignal<string | undefined>(undefined)
  const [hoverPreview, setHoverPreview] = createSignal<string | undefined>(undefined)
  const [keyboardPreview, setKeyboardPreview] = createSignal<string | undefined>(undefined)
  const [autoLayoutHovered, setAutoLayoutHovered] = createSignal(false)
  const [autoLayoutFocused, setAutoLayoutFocused] = createSignal(false)
  const [autoLayoutTooltipDismissed, setAutoLayoutTooltipDismissed] = createSignal(false)
  const autoLayoutTooltipOpen = () => (autoLayoutHovered() || autoLayoutFocused()) && !autoLayoutTooltipDismissed()
  const autoLayoutTooltipId = createUniqueId()
  const [autoLayoutTooltipPosition, setAutoLayoutTooltipPosition] = createSignal<{ left: number; top: number }>()
  const tooltipRefs: {
    autoLayoutAnchor: HTMLButtonElement | undefined
    autoLayoutTooltip: HTMLDivElement | undefined
  } = {
    autoLayoutAnchor: undefined,
    autoLayoutTooltip: undefined,
  }

  function leaveAutoLayoutTooltip(event: MouseEvent) {
    const next = event.relatedTarget
    if (!(next instanceof Node) || (!tooltipRefs.autoLayoutAnchor?.contains(next) && !tooltipRefs.autoLayoutTooltip?.contains(next))) {
      setAutoLayoutHovered(false)
    }
  }

  createEffect(
    () => autoLayoutTooltipOpen(),
    open => {
      if (!open || !tooltipRefs.autoLayoutAnchor) return
      const anchor = tooltipRefs.autoLayoutAnchor
      const position = () => {
        const bounds = anchor.getBoundingClientRect()
        setAutoLayoutTooltipPosition({ left: bounds.left, top: bounds.bottom + 6 })
      }
      position()
      window.addEventListener('resize', position)
      window.addEventListener('scroll', position, true)
      return () => {
        window.removeEventListener('resize', position)
        window.removeEventListener('scroll', position, true)
      }
    },
  )

  return {
    danmakuSendQueue, wall, setWall, rooms, roomsById, setRooms, initialLayout, layout, setLayout,
    appearance, setAppearance, mirrorLayout, setMirrorLayout, resetVersion, setResetVersion, focus,
    setFocus, lastSelectedRoom, setLastSelectedRoom, selected, setSelected, pinned, setPinned,
    dualArrangement, setDualArrangement, effectiveDualMode, setEffectiveDualMode, hover, setHover,
    hoverPreview, setHoverPreview, keyboardPreview, setKeyboardPreview, setAutoLayoutHovered,
    setAutoLayoutFocused, setAutoLayoutTooltipDismissed, autoLayoutTooltipOpen,
    autoLayoutTooltipId, autoLayoutTooltipPosition, tooltipRefs, leaveAutoLayoutTooltip,
  }
}

export type WallState = ReturnType<typeof useWallState>
