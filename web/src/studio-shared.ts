import type { StudioInspectorTab } from './studio-inspector-model.ts'

export const clockFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

export type StudioContextAnchor = {
  at: number
  seq?: number
}

export type StudioFilterTab = StudioInspectorTab
