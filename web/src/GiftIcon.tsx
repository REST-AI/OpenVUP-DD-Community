import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js'
import { emoteUrl } from './live-danmaku.ts'
import { Gift } from './icons.tsx'
import {
  lookupGiftCatalog,
  prefetchDesktopGiftCatalog,
  subscribeGiftCatalog,
} from './gift-catalog-cache.ts'

export function GiftIcon(props: {
  roomId: string
  giftId?: string
  giftName: string
  iconUrl?: string
  catalogLive?: boolean
  blind?: boolean
  size?: number
  class?: string
  imgClass?: string
}) {
  const [failed, setFailed] = createSignal<readonly string[]>([])
  const [catalogTick, setCatalogTick] = createSignal(0)
  const direct = createMemo(() => emoteUrl(props.iconUrl))
  const hasDirect = createMemo(() => {
    const url = direct()
    return url && !failed().includes(url) ? url : undefined
  })
  const canUseCatalog = createMemo(() => props.catalogLive === true && !props.blind && !hasDirect())
  createEffect(
    () => [props.roomId, props.giftId, props.giftName, canUseCatalog()] as const,
    ([roomId, , , allowed]) => {
      if (!allowed) return
      onCleanup(subscribeGiftCatalog(() => setCatalogTick(v => v + 1)))
      void prefetchDesktopGiftCatalog(roomId, true)
    },
  )
  const resolvedUrl = createMemo(() => {
    if (!canUseCatalog()) return hasDirect()
    catalogTick()
    const url = lookupGiftCatalog(props.roomId, props.giftId, props.giftName)?.iconUrl
    return url && !failed().includes(url) ? url : undefined
  })

  const px = () => props.size ?? 22

  return (
    <span
      class={['dd-gift-icon-frame', props.class, { 'is-fallback': !resolvedUrl() }]}
      style={{ '--gift-icon-size': `${px()}px` }}
      aria-hidden={resolvedUrl() ? undefined : 'true'}
    >
      <Show
        when={resolvedUrl()}
        fallback={<Gift size={Math.max(12, Math.round(px() * 0.62))} strokeWidth={1.75} aria-hidden="true" />}
      >
        {src => (
          <img
            class={props.imgClass ?? 'dd-gift-icon-img'}
            src={src()}
            alt={props.giftName}
            referrerpolicy="no-referrer"
            loading="lazy"
            decoding="async"
            onError={event => {
              const url = event.currentTarget.getAttribute('src')
              if (url) setFailed(previous => [...previous.slice(-1), url])
            }}
          />
        )}
      </Show>
    </span>
  )
}
