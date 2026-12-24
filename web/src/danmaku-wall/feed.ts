import { createEffect, createSignal, untrack } from 'solid-js'
import type { LiveFeedStore } from '../live-feed-store.ts'

export function createSolidFeedState(getStore: () => LiveFeedStore) {
  const initial = untrack(getStore).getSnapshot()
  const [feed, setFeed] = createSignal(initial.feed)
  const [gifts, setGifts] = createSignal(initial.gifts)
  const [states, setStates] = createSignal(initial.states)
  const [reconnecting, setReconnecting] = createSignal(initial.reconnecting)

  createEffect(getStore, store => {
    const sync = () => {
      const snap = store.getSnapshot()
      setFeed(snap.feed)
      setGifts(snap.gifts)
      setStates(snap.states)
      setReconnecting(snap.reconnecting)
    }
    const unsubscribe = store.subscribe(sync)
    sync()
    return unsubscribe
  })

  return { feed, gifts, states, reconnecting }
}

export function createSolidSuperChats(getStore: () => LiveFeedStore) {
  const [superChats, setSuperChats] = createSignal(untrack(getStore).getSuperChats())

  createEffect(getStore, store => {
    const sync = () => {
      setSuperChats(store.getSuperChats())
    }
    const unsubscribe = store.subscribeSuperChats(sync)
    sync()
    return unsubscribe
  })

  return superChats
}
