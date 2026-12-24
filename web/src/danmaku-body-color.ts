import { isGuardLevel, type LiveComment } from './live-danmaku.ts'

/** Identity is scoped to the current room. Neither a fan medal nor source RGB grants a guard color. */
export function danmakuBodyColor(
  message: Pick<LiveComment, 'textColor' | 'guardLevel'> & { amount?: number },
  enabled: boolean,
): string | undefined {
  if (!enabled || message.amount !== undefined || !isGuardLevel(message.guardLevel)) return
  return `var(--danmaku-guard-${message.guardLevel})`
}
