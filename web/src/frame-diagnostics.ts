export type FrameAttribution = {
  networkStalls: number
  decodeDropped: number
  decodeTotal: number
  renderJankFrames: number
  avgFrameMs: number
  primaryCause: 'healthy' | 'network' | 'decode' | 'render'
}

export function classifyDropCause(input: {
  networkStalls: number
  decodeDropped: number
  decodeTotal: number
  renderJankFrames: number
  avgFrameMs: number
}): FrameAttribution['primaryCause'] {
  if (input.networkStalls >= 2) return 'network'
  const decodeDropRate = input.decodeTotal >= 30 ? input.decodeDropped / input.decodeTotal : 0
  if (decodeDropRate >= 0.03 || input.decodeDropped >= 15) return 'decode'
  if (input.renderJankFrames >= 4 || input.avgFrameMs > 28) return 'render'
  return 'healthy'
}

export const causeLabel: Record<FrameAttribution['primaryCause'], string> = {
  healthy: '流畅',
  network: '网络阻塞',
  decode: '媒体解码掉帧',
  render: '页面渲染掉帧',
}
