import type { CommerceGiftItem, GiftContextData } from './commerce-types.ts'
import { emoteUrl } from './live-danmaku.ts'

export type CatalogGiftEnrichment = {
  iconUrl?: string
  categoryLabel?: string
  unitPrice?: number
  unitLabel?: string
  cnyPerUnit?: number
  inShelf: true
}

type DesktopCommerceBridge = {
  getGiftContext?: (roomId: string, accountUid: string) => Promise<GiftContextData>
}

type CachedRoomCatalog = {
  expiresAt: number
  byGiftId: Map<string, CatalogGiftEnrichment>
  byName: Map<string, CatalogGiftEnrichment | undefined>
}

const CATALOG_TTL_MS = 5 * 60_000
const RETRY_MS = 30_000
const MAX_ROOMS = 32
const roomCache = new Map<string, CachedRoomCatalog>()
const inFlight = new Map<string, symbol>()
const listeners = new Set<() => void>()

export function subscribeGiftCatalog(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function readDesktopCommerceBridge(): DesktopCommerceBridge | undefined {
  if (typeof window === 'undefined' || (window.top && window.top !== window) || window.location.search || window.location.hash) return
  if (!['/', '/index.html'].includes(window.location.pathname)) return
  const bridge = (window as Window & { openvupDDDesktopAccount?: { commerce?: DesktopCommerceBridge } }).openvupDDDesktopAccount
  return bridge?.commerce
}

function remember(roomId: string, items: readonly CommerceGiftItem[], ttl: number) {
  const byGiftId = new Map<string, CatalogGiftEnrichment>()
  const byName = new Map<string, CatalogGiftEnrichment | undefined>()
  for (const item of items) {
    // Never retain wallet, bag, order or quote data from the commerce bridge.
    if (item.category !== 'catalog') continue
    const { platformGiftId, categoryLabel } = item as CommerceGiftItem & { platformGiftId?: string; categoryLabel?: string }
    const id = platformGiftId?.trim() || item.id?.trim()
    const name = item.name?.trim()
    if (!id || !name || byGiftId.has(id)) continue
    const entry: CatalogGiftEnrichment = {
      iconUrl: emoteUrl(item.iconUrl), categoryLabel, unitPrice: item.unitPrice,
      unitLabel: item.unitLabel, cnyPerUnit: item.cnyPerUnit, inShelf: true,
    }
    byGiftId.set(id, entry)
    byName.set(name, byName.has(name) ? undefined : entry)
  }
  roomCache.delete(roomId)
  roomCache.set(roomId, { expiresAt: Date.now() + ttl, byGiftId, byName })
  if (roomCache.size > MAX_ROOMS) roomCache.delete(roomCache.keys().next().value!)
  for (const listener of listeners) listener()
}

function currentCatalog(roomId: string) {
  const entry = roomCache.get(roomId)
  if (entry && entry.expiresAt > Date.now()) return entry
  roomCache.delete(roomId)
}

export function lookupGiftCatalog(roomId: string, giftId?: string, giftName?: string) {
  const entry = currentCatalog(roomId)
  // A supplied id takes precedence even on a miss. Names can collide.
  return giftId ? entry?.byGiftId.get(giftId) : entry?.byName.get(giftName?.trim() ?? '')
}

export async function prefetchDesktopGiftCatalog(roomId: string, live: boolean): Promise<void> {
  if (!live || !roomId || currentCatalog(roomId) || inFlight.has(roomId) || inFlight.size >= MAX_ROOMS) return
  const bridge = readDesktopCommerceBridge()
  if (!bridge?.getGiftContext) return
  const token = Symbol()
  inFlight.set(roomId, token)
  try {
    // #125 reserves account-specific quotes for the purchase UI. An empty UID
    // requests the public shelf only, even when the viewer is signed in.
    const data = await bridge.getGiftContext(roomId, '')
    if (inFlight.get(roomId) !== token) return
    if (data.mode === 'bridge' && !data.error && data.roomId === roomId && data.accountUid === '' && Array.isArray(data.items)) {
      remember(roomId, data.items, CATALOG_TTL_MS)
    } else {
      remember(roomId, [], RETRY_MS)
    }
  } catch {
    if (inFlight.get(roomId) === token) remember(roomId, [], RETRY_MS)
  } finally {
    if (inFlight.get(roomId) === token) inFlight.delete(roomId)
  }
}

export function clearGiftCatalogCache() {
  roomCache.clear()
  inFlight.clear()
}
