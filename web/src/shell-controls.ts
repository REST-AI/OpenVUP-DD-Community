export type SidebarTabId = 'sources' | 'danmaku' | 'audio' | 'quality'

export const DEFAULT_SIDEBAR_TAB: SidebarTabId = 'sources'
export const SIDEBAR_TAB_STORAGE_KEY = 'openvup-dd:sidebar-tab'

export const SIDEBAR_TABS: readonly { id: SidebarTabId; label: string; hint: string }[] = [
  { id: 'sources', label: '来源', hint: '开播填人、在播管理、自动加入与联动' },
  { id: 'danmaku', label: '弹幕', hint: '浮层开关、阅读参数、发送目标与副屏事件机' },
  { id: 'audio', label: '声音', hint: '总声音、推子声道分配、辅助与实时字幕' },
  { id: 'quality', label: '画质', hint: '清晰度策略、逐房拉流监控、诊断与外观' },
]

export function parseSidebarTab(value: string | null | undefined): SidebarTabId {
  if (value === 'sources' || value === 'danmaku' || value === 'audio' || value === 'quality') {
    return value
  }
  return DEFAULT_SIDEBAR_TAB
}

export function loadSidebarTab(storage?: Pick<Storage, 'getItem'>): SidebarTabId {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined)
    return parseSidebarTab(store?.getItem(SIDEBAR_TAB_STORAGE_KEY))
  } catch {
    return DEFAULT_SIDEBAR_TAB
  }
}

export function saveSidebarTab(tab: SidebarTabId, storage?: Pick<Storage, 'setItem'>): void {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined)
    store?.setItem(SIDEBAR_TAB_STORAGE_KEY, tab)
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}
