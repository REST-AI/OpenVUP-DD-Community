export type CommerceMode = 'bridge' | 'demo'

export type CommerceAccountView = {
  uid: string
  name: string
  avatar?: string
  signedIn: boolean
  reason?: string
}

export type GiftCategory = 'catalog' | 'bag' | 'blindbox'

export type GiftGlyphKind = 'flower' | 'box' | 'spark' | 'mic' | 'heart' | 'badge'

export type CommerceGiftItem = {
  id: string
  name: string
  platformGiftId?: string
  categoryLabel?: string
  priceGold?: number | null
  allowCustomQuantity?: boolean
  category: GiftCategory
  /** Actual charge per unit in currency unit (0 for bag items). */
  unitPrice: number
  unitLabel: string
  /** Optional CNY conversion per unit (e.g. 10 battery = 1 CNY => 0.1). */
  cnyPerUnit?: number
  iconUrl?: string
  glyph: GiftGlyphKind
  /** Preset quick quantity choices allowed for this gift. */
  quickQuantities?: readonly number[]
  maxQuantity?: number
  /** Bag batch metadata (present when category === 'bag'). */
  bagBatchId?: string
  bagStock?: number
  bagExpiresAt?: number
  bagExpiresLabel?: string
  bagScopeLabel?: string
  /** Blindbox disclosure: actual cost vs prize face value. */
  blindboxNote?: string
  /** Unavailable reason (renders greyed-out and blocks selection/confirm). */
  unavailableReason?: string
  /** Recently gifted or room-featured flag. */
  recent?: boolean
  /** Quote version token to detect server-side price/stock changes. */
  quoteVersion: string
}

export type GiftContextData = {
  anchorUid?: string
  anchorName?: string
  canonicalRoomId?: string
  sendDisabledReason?: string
  warning?: string
  pendingOrder?: GiftOrderReceipt
  mode: CommerceMode
  roomId: string
  accountUid: string
  balance: number | null
  balanceUnit: string
  /** Conversion to CNY for display (e.g. 0.1 means 10 battery = ¥1). */
  balanceCnyRate?: number
  items: readonly CommerceGiftItem[]
  fetchedAt: number
  error?: string
}

export type GiftOrderStatus =
  | 'confirmed'
  | 'broadcast_delayed'
  | 'rejected'
  | 'uncertain'

export type GiftOrderReceipt = {
  orderId: string
  clientRequestId: string
  roomId: string
  roomName: string
  accountUid: string
  giftId: string
  giftName: string
  platformGiftId?: string
  canonicalRoomId?: string
  anchorUid?: string
  bagBatchId?: string
  category?: GiftCategory
  quantity: number
  actualCost: number
  unitLabel: string
  isBag: boolean
  status: GiftOrderStatus
  message: string
  /** Platform official order check URL when result is uncertain or rejected. */
  officialCheckUrl?: string
  remainingBalance?: number | null
  updatedAt: number
}

export type SendGiftRequest = {
  clientRequestId: string
  roomId: string
  accountUid: string
  giftId: string
  quantity: number
  expectedUnitPrice: number
  quoteVersion: string
  bagBatchId?: string
}

export type SuperChatTierOption = {
  id: string
  amount: number
  currencySymbol: string
  unitLabel: string
  durationSec: number
  durationLabel: string
  maxLength: number
  /** Visual tier aligned with DD SuperChatStack palette (base / mid / high). */
  visualTier: 'base' | 'mid' | 'high'
  unavailableReason?: string
  quoteVersion: string
}

export type SuperChatConfigData = {
  anchorUid?: string
  anchorName?: string
  canonicalRoomId?: string
  sendDisabledReason?: string
  warning?: string
  pendingOrder?: SuperChatOrderReceipt
  lastDisplayedOrder?: SuperChatOrderReceipt
  mode: CommerceMode
  roomId: string
  accountUid: string
  enabled: boolean
  disabledReason?: string
  balanceCny: number | null
  tiers: readonly SuperChatTierOption[]
  fetchedAt: number
  error?: string
}

export type SuperChatStageState = 'pending' | 'active' | 'done' | 'warn' | 'error'

export type SuperChatLifecycleStatus =
  | 'auditing'
  | 'revise_required'
  | 'rejected'
  | 'displaying'
  | 'recalled'
  | 'display_ended'
  | 'uncertain'

export type SuperChatOrderReceipt = {
  orderId: string
  /** The platform's getMessage id, distinct from the payment order id. */
  messageId?: string
  firstCheckedAt?: number
  clientRequestId: string
  roomId: string
  roomName: string
  accountUid: string
  amount: number
  currencySymbol: string
  durationLabel: string
  text: string
  status: SuperChatLifecycleStatus
  message: string
  /** Explicit 4-stage lifecycle breakdown (submit, charge, audit, display). */
  stages: {
    submit: { state: SuperChatStageState; label: string }
    charge: { state: SuperChatStageState; label: string }
    audit: { state: SuperChatStageState; label: string }
    display: { state: SuperChatStageState; label: string }
  }
  officialCheckUrl?: string
  remainingBalanceCny?: number | null
  updatedAt: number
}

export type SendSuperChatRequest = {
  clientRequestId: string
  roomId: string
  accountUid: string
  tierId: string
  amount: number
  text: string
  quoteVersion: string
}

// A matching preflight failure guarantees the native client never sent a purchase.
export type PreflightFailure = Pick<SendGiftRequest, 'clientRequestId' | 'accountUid' | 'roomId'> & {
  notSubmitted: string
}

/**
 * The production bridge is bound to the desktop workbench. A query may receive the original clientRequestId
 * when the first response was lost. Every receipt must echo that request ID.
 */
export type DesktopCommerceBridge = {
  openOfficialOrders?: () => Promise<void>
  getGiftContext?: (roomId: string, accountUid: string) => Promise<GiftContextData>
  reviewGift?: (req: SendGiftRequest) => Promise<string | null>
  cancelGiftReview?: (clientRequestId: string) => Promise<void>
  sendGift?: (req: SendGiftRequest) => Promise<GiftOrderReceipt | PreflightFailure>
  queryGiftOrder?: (orderId: string, roomId: string, accountUid: string) => Promise<GiftOrderReceipt>
  getSuperChatConfig?: (roomId: string, accountUid: string) => Promise<SuperChatConfigData>
  /** Only the bundled confirmation page can grant a single-use replacement quote. */
  reviewSuperChat?: (req: SendSuperChatRequest) => Promise<string | null>
  cancelSuperChatReview?: (clientRequestId: string) => Promise<void>
  sendSuperChat?: (req: SendSuperChatRequest) => Promise<SuperChatOrderReceipt | PreflightFailure>
  querySuperChatOrder?: (orderId: string, roomId: string, accountUid: string) => Promise<SuperChatOrderReceipt>
}

declare global {
  interface Window {
    openvupDDDesktopCommerce?: DesktopCommerceBridge
  }
}
