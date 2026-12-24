import { createEffect, createMemo, createSignal, onSettled, type Accessor } from 'solid-js'
import { LiveFeedStore, phaseLabel, type LiveFeedSnapshot } from './live-feed-store.ts'

export {
  phaseLabel,
  LiveFeedStore,
  emptyFeed,
  emptyGiftFeed,
  type Feed,
  type GiftFeed,
  type GiftHistory,
  type History,
  type LiveFeedSnapshot,
} from './live-feed-store.ts'

export function useLiveFeedStore(
  key: Accessor<string>,
  identity?: Accessor<string | undefined>,
): LiveFeedStore {
  const store = new LiveFeedStore()
  const currentKey = createMemo(() => key())
  const currentIdentity = createMemo(() => identity?.())

  createEffect(
    () => [currentKey(), currentIdentity()] as const,
    ([nextKey, nextIdentity]) => {
      store.setParams(nextKey, nextIdentity)
    },
  )

  onSettled(() => () => store.dispose())

  return store
}

export function useLiveFeed(
  key: Accessor<string>,
  identity?: Accessor<string | undefined>,
): Accessor<LiveFeedSnapshot> {
  const store = useLiveFeedStore(key, identity)
  const [snapshot, setSnapshot] = createSignal<LiveFeedSnapshot>(store.getSnapshot())

  onSettled(() => {
    const sync = () => setSnapshot(store.getSnapshot())
    const unsubscribe = store.subscribe(sync)
    sync()
    return unsubscribe
  })

  return snapshot
}
