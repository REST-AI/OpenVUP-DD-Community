type GiftIdentity = {
  roomId: string
  tid?: string
  giftId?: string
  giftName?: string
  quantity?: number
  senderUid?: string
}

type Entry<T> = { key: string; nameKey: string; giftId?: string; senderUid?: string; quantity?: number; value: T }

/**
 * A V2 transaction may include several items. A partial SEND_GIFT without
 * an item ID can only match a unique item of that name in the same room.
 * Keep both indexes bounded together. Never invent a transaction for a gift
 * without a tid (batch_combo_id is shared by many different transactions).
 */
export function createGiftIndex<T>(limit: number, retention?: { rooms: number; perRoom: number }) {
  const orders = new Map<string, Entry<T>>()
  const byName = new Map<string, Set<Entry<T>>>()

  // The shared window covers reconnects. Reserve a room-local window as
  // well on long-lived servers so a burst elsewhere cannot evict a quiet
  // room's still-visible transactions. Both sets reference the same entry.
  const recent = new Set<Entry<T>>()
  const perRoom = new Map<string, Set<Entry<T>>>()
  const reserved = new Set<Entry<T>>()

  function expire(entry: Entry<T>) {
    if (recent.has(entry) || reserved.has(entry)) return
    orders.delete(entry.key)
    const siblings = byName.get(entry.nameKey)!
    siblings.delete(entry)
    if (!siblings.size) byName.delete(entry.nameKey)
  }

  function reserve(roomId: string, entry: Entry<T>) {
    if (!retention) return
    const room = perRoom.get(roomId) ?? new Set<Entry<T>>()
    perRoom.delete(roomId)
    perRoom.set(roomId, room)
    room.add(entry)
    reserved.add(entry)
    if (room.size > retention.perRoom) {
      const oldest = room.values().next().value!
      room.delete(oldest)
      reserved.delete(oldest)
      expire(oldest)
    }
    if (perRoom.size > retention.rooms) {
      const [id, oldest] = perRoom.entries().next().value!
      perRoom.delete(id)
      for (const old of oldest) {
        reserved.delete(old)
        expire(old)
      }
    }
  }

  return function receive(
    item: GiftIdentity,
    create: () => T,
    update: (current: T) => boolean,
  ): T | undefined {
    const { roomId, tid, giftId, giftName, quantity, senderUid } = item
    if (!tid) return create()
    const nameKey = JSON.stringify([roomId, tid, 'name', giftName])
    const key = giftId ? JSON.stringify([roomId, tid, 'id', giftId]) : nameKey
    const names = byName.get(nameKey)
    let existing = orders.get(key)
    if (!existing && names) {
      if (!giftId && names.size > 1) return
      if (names.size === 1) {
        const candidate = names.values().next().value!
        if (!candidate.giftId || !giftId) existing = candidate
      }
    }
    if (existing) {
      if ((existing.quantity !== undefined && quantity !== undefined && existing.quantity !== quantity)
        || (existing.senderUid && senderUid && existing.senderUid !== senderUid)) return
      // This is an internal collision check only. Never publish a recovered UID.
      existing.senderUid ??= senderUid
      if (!update(existing.value)) return
      if (!existing.giftId && giftId) {
        orders.delete(existing.nameKey)
        existing.giftId = giftId
        existing.key = key
        orders.set(key, existing)
      }
      return existing.value
    }

    const value = create()
    const entry = { key, value, nameKey, quantity, senderUid, giftId }
    orders.set(key, entry)
    const set = names ?? new Set<Entry<T>>()
    set.add(entry)
    byName.set(nameKey, set)
    reserve(roomId, entry)
    recent.add(entry)
    if (recent.size > limit) {
      const oldest = recent.values().next().value!
      recent.delete(oldest)
      expire(oldest)
    }
    return value
  }
}
