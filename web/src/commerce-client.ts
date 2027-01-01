import { tryLocalUuid } from './local-id.ts'
import type {
  CommerceAccountView,
  CommerceGiftItem,
  CommerceMode,
  DesktopCommerceBridge,
  PreflightFailure,
  GiftContextData,
  GiftOrderReceipt,
  SendGiftRequest,
  SendSuperChatRequest,
  SuperChatConfigData,
  SuperChatLifecycleStatus,
  SuperChatOrderReceipt,
  SuperChatTierOption,
} from './commerce-types.ts'
import type { ComposerRoom } from './composer-types.ts'
import type { DesktopAccountStatus } from './desktop-account.ts'
import { getDesktopAccountBridge } from './desktop-account.ts'

const SC_DRAFTS_KEY = 'openvup-dd:sc-drafts:v1'
const GIFT_FAVORITES_KEY = 'openvup-dd:gift-favorites:v1'

export const BILI_OFFICIAL_ORDER_URL = 'https://live.bilibili.com/p/html/live-app-protocol/help-android.html?is_live_webview=1'

export type SuperChatDraftEntry = {
  text: string
  tierId?: string
  updatedAt: number
}

export function getDesktopCommerceBridge(): DesktopCommerceBridge | null {
  if (typeof window === 'undefined') return null
  if (import.meta.env?.DEV) return window.openvupDDDesktopCommerce ?? null
  // No test injection in a release. Authority is checked again by the native
  // command against the calling window and URL, then per order by the user.
  const native = getDesktopAccountBridge()
  const property = Object.getOwnPropertyDescriptor(window, 'openvupDDDesktopAccount')
  if (!native?.commerce || property?.value !== native || property?.configurable || property?.writable
    || !Object.isFrozen(native) || !Object.isFrozen(native.commerce)
    || !/^http:\/\/127\.0\.0\.1:5341\/(?:index\.html)?$/.test(window.location.href)) return null
  return native.commerce
}

function previewAvailable() {
  return import.meta.env?.DEV ?? (typeof window === 'undefined')
}

export function openCommerceSession() {
  const bridge = getDesktopCommerceBridge()
  const mode: CommerceMode = !bridge && previewAvailable() ? 'demo' : 'bridge'
  return { mode, bridge } as const
}

type CommerceSession = ReturnType<typeof openCommerceSession>

export function isCommerceSessionCurrent(session: CommerceSession) {
  const current = openCommerceSession()
  return session.bridge === current.bridge && session.mode === current.mode
}

function checkedBridge(session: CommerceSession) {
  if (!isCommerceSessionCurrent(session)) {
    throw new Error('消费连接已变化，请重新打开面板。')
  }
  if (session.mode === 'bridge' && !session.bridge) throw new Error('当前窗口无法连接消费服务，请使用 DD 桌面主窗口。')
  return session.bridge
}

export function resolveCommerceAccount(
  desktopMode: boolean | undefined,
  status: DesktopAccountStatus | null | undefined,
): CommerceAccountView {
  if (!desktopMode && !previewAvailable()) {
    return { uid: '', name: '未连接桌面账号', signedIn: false, reason: '请在 DD 桌面主窗口中登录后使用。' }
  }
  if (!desktopMode) {
    return {
      uid: 'demo-local',
      name: '本机预览账号',
      signedIn: true,
    }
  }
  if (!status || status.phase === 'checking') {
    return { uid: '', name: '检查账号中', signedIn: false, reason: '正在检查本机 B 站账号状态，请稍候。' }
  }
  if (status.phase === 'authorizing') {
    return { uid: '', name: '登录中', signedIn: false, reason: '请先完成本机 B 站账号登录。' }
  }
  if (status.phase === 'expired') {
    return { uid: '', name: '登录已过期', signedIn: false, reason: '本机 B 站登录已过期，请重新登录后再操作消费。' }
  }
  if (status.phase !== 'ready' || !status.authorized || status.purgePending || !status.account?.uid) {
    return { uid: '', name: '未登录', signedIn: false, reason: '请先在顶部工具栏登录本机 B 站账号。' }
  }
  return {
    uid: status.account.uid,
    name: status.account.name,
    avatar: status.account.avatar,
    signedIn: true,
  }
}

export function formatCommerceRoomLabel(rooms: readonly ComposerRoom[], biliId: string | undefined): string {
  if (!biliId) return '未选直播间'
  const found = rooms.find(room => room.biliId === biliId)
  if (!found) return `已移除 ${biliId}`
  const duplicate = rooms.some(room => room.biliId !== biliId && room.name === found.name)
  return duplicate ? `${found.name} ${found.biliId}` : found.name
}

export function superChatDraftKey(accountUid: string, roomId: string): string {
  return `${accountUid || 'anon'}:${roomId}`
}

export function loadSuperChatDrafts(mode: CommerceMode): Record<string, SuperChatDraftEntry> {
  try {
    const raw = localStorage.getItem(SC_DRAFTS_KEY + ':' + mode)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, SuperChatDraftEntry>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).filter(([, entry]) => typeof entry?.text === 'string'))
  } catch {
    return {}
  }
}

export function saveSuperChatDrafts(mode: CommerceMode, drafts: Record<string, SuperChatDraftEntry>): void {
  try {
    localStorage.setItem(SC_DRAFTS_KEY + ':' + mode, JSON.stringify(drafts))
  } catch {
    /* ignore storage quota failures */
  }
}

export function loadFavoriteGiftIds(mode: CommerceMode): Set<string> {
  try {
    const raw = localStorage.getItem(GIFT_FAVORITES_KEY + ':' + mode)
    if (!raw) return new Set(mode === 'demo' ? ['flower', 'blindbox-star'] : [])
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set()
  } catch {
    return new Set(mode === 'demo' ? ['flower', 'blindbox-star'] : [])
  }
}

export function saveFavoriteGiftIds(mode: CommerceMode, ids: ReadonlySet<string>): void {
  try {
    localStorage.setItem(GIFT_FAVORITES_KEY + ':' + mode, JSON.stringify([...ids]))
  } catch {
    /* ignore */
  }
}

export function createClientRequestId(prefix: 'gift' | 'sc'): string {
  const rand = tryLocalUuid()?.slice(0, 8) || Math.random().toString(36).slice(2, 10)
  return `${prefix}-${Date.now().toString(36)}-${rand}`
}

export type GiftValidationResult =
  | { ok: true; actualCost: number; maxAllowedQty: number }
  | { ok: false; reason: string; maxAllowedQty: number }

export function validateGiftSelection(params: {
  account: CommerceAccountView
  roomPresent: boolean
  roomRemovedAfterLock: boolean
  gift: CommerceGiftItem | undefined
  quantity: number
  balance: number | null
  balanceUnit: string
}): GiftValidationResult {
  const { account, roomPresent, roomRemovedAfterLock, gift, quantity, balance, balanceUnit } = params
  if (!account.signedIn || !account.uid) {
    return { ok: false, reason: account.reason ?? '请先登录本机 B 站账号后再送礼。', maxAllowedQty: 1 }
  }
  if (roomRemovedAfterLock || !roomPresent) {
    return { ok: false, reason: '目标直播间已移除或变更，请重新选择消费目标后再核对。', maxAllowedQty: 1 }
  }
  if (!gift) {
    return { ok: false, reason: '请选择要赠送的礼物。', maxAllowedQty: 1 }
  }
  if (gift.unavailableReason) {
    return { ok: false, reason: gift.unavailableReason, maxAllowedQty: 1 }
  }
  if (gift.category === 'bag' && (!gift.bagBatchId || !Number.isSafeInteger(gift.bagStock)
    || (gift.bagExpiresAt !== undefined && !(gift.bagExpiresAt > Date.now())))) {
    return { ok: false, reason: '背包批次无效或已过期，不会自动补买。', maxAllowedQty: 0 }
  }
  const maximum = gift.maxQuantity ?? (gift.allowCustomQuantity === false ? Math.max(0, ...gift.quickQuantities ?? []) : 999)
  const stockCap = gift.category === 'bag' ? Math.min(maximum, Math.max(0, gift.bagStock ?? 0)) : maximum
  if (gift.category === 'bag' && stockCap <= 0) {
    return { ok: false, reason: '该背包批次库存已耗尽，不会自动转为付费购买。', maxAllowedQty: 0 }
  }
  if (!Number.isSafeInteger(quantity) || quantity <= 0) {
    return { ok: false, reason: '赠送数量须为正整数。', maxAllowedQty: stockCap }
  }
  if (gift.category === 'bag' && quantity > stockCap) {
    return { ok: false, reason: `背包库存仅剩 ${stockCap} 个，不会自动转为付费购买。`, maxAllowedQty: stockCap }
  }
  if (quantity > stockCap || (gift.maxQuantity !== undefined && quantity > gift.maxQuantity)) {
    return { ok: false, reason: `单次最多赠送 ${gift.maxQuantity ?? stockCap} 个。`, maxAllowedQty: stockCap }
  }
  if (gift.allowCustomQuantity === false && !gift.quickQuantities?.includes(quantity)) {
    return { ok: false, reason: '请使用平台指定的赠送数量。', maxAllowedQty: stockCap }
  }
  const totalGold = (gift.priceGold ?? gift.unitPrice * 100) * quantity
  const actualCost = gift.category === 'bag' ? 0 : totalGold / 100
  if ((gift.category !== 'bag' && (!Number.isSafeInteger(totalGold) || totalGold <= 0
    || gift.priceGold === null || (gift.priceGold !== undefined && gift.priceGold / 100 !== gift.unitPrice))) || (actualCost > 0
    && (gift.unitLabel !== balanceUnit || balance === null || !Number.isFinite(balance)))) {
    return { ok: false, reason: '报价或余额异常，请刷新后重试。', maxAllowedQty: stockCap }
  }
  if (actualCost > 0 && balance !== null && actualCost > balance) {
    return {
      ok: false,
      reason: '余额不足',
      maxAllowedQty: stockCap,
    }
  }
  return { ok: true, actualCost, maxAllowedQty: stockCap }
}

export type GiftConfirmationSnapshot = {
  accountUid: string
  roomId: string
  giftId: string
  quantity: number
  unitPrice: number
  quoteVersion: string
  bagStock?: number
  bagBatchId?: string
  category?: CommerceGiftItem['category']
  unitLabel?: string
}

export function detectGiftConfirmationStale(
  snapshot: GiftConfirmationSnapshot,
  current: {
    accountUid: string
    roomId: string | undefined
    roomPresent: boolean
    gift: CommerceGiftItem | undefined
    quantity: number
  },
): string | null {
  if (current.accountUid !== snapshot.accountUid) return '当前账号已切换，旧核对已失效，请重新核对。'
  if (!current.roomPresent || current.roomId !== snapshot.roomId) return '消费目标房间已变化或移除，旧核对已失效，请重新选房核对。'
  if (!current.gift || current.gift.id !== snapshot.giftId) return '所选商品已变化，请重新核对。'
  if (current.gift.unavailableReason) return `该礼物当前不可用：${current.gift.unavailableReason}`
  if (current.gift.unitPrice !== snapshot.unitPrice || current.gift.quoteVersion !== snapshot.quoteVersion) {
    return '商品报价已更新，旧核对已失效，请重新核对实际消耗。'
  }
  if ((snapshot.category && current.gift.category !== snapshot.category)
    || (snapshot.unitLabel && snapshot.unitLabel !== current.gift.unitLabel)
    || snapshot.bagBatchId !== current.gift.bagBatchId || snapshot.bagStock !== current.gift.bagStock
    || (current.gift.bagExpiresAt !== undefined && !(current.gift.bagExpiresAt > Date.now()))) {
    return '商品或背包批次已变化，请重新核对。'
  }
  if (current.quantity !== snapshot.quantity) return '赠送数量已调整，请重新核对。'
  return null
}

export type SuperChatValidationResult =
  | { ok: true; textLength: number }
  | { ok: false; reason: string; textLength: number }

export function validateSuperChatDraft(params: {
  account: CommerceAccountView
  roomPresent: boolean
  roomRemovedAfterLock: boolean
  configEnabled: boolean
  configDisabledReason?: string
  tier: SuperChatTierOption | undefined
  text: string
  balanceCny: number | null
}): SuperChatValidationResult {
  const trimmed = params.text.trim()
  const textLength = trimmed.length
  if (!params.account.signedIn || !params.account.uid) {
    return { ok: false, reason: params.account.reason ?? '请先登录本机 B 站账号后再发送醒目留言。', textLength }
  }
  if (params.roomRemovedAfterLock || !params.roomPresent) {
    return { ok: false, reason: '目标直播间已移除或变更，草稿已保留，请重新选房后再核对。', textLength }
  }
  if (!params.configEnabled) {
    return { ok: false, reason: params.configDisabledReason ?? '当前直播间暂未开启醒目留言功能。', textLength }
  }
  if (!params.tier) {
    return { ok: false, reason: '当前直播间暂无可用醒目留言档位。', textLength }
  }
  if (params.tier.unavailableReason) {
    return { ok: false, reason: params.tier.unavailableReason, textLength }
  }
  if (textLength === 0) {
    return { ok: false, reason: '请输入醒目留言内容。', textLength }
  }
  if (textLength > params.tier.maxLength) {
    return { ok: false, reason: `超出当前档位字数上限（${textLength}/${params.tier.maxLength}）。`, textLength }
  }
  if (!Number.isSafeInteger(params.tier.amount) || params.tier.amount <= 0
    || params.tier.currencySymbol !== '¥' || params.balanceCny === null || !Number.isFinite(params.balanceCny)) {
    return { ok: false, reason: '档位金额或余额异常，请刷新重试。', textLength }
  }
  if (params.tier.amount > params.balanceCny) {
    return { ok: false, reason: `余额不足，本档需 ${(params.tier.amount * 10).toLocaleString('zh-CN')} 电池（¥${params.tier.amount}），当前余额 ¥${params.balanceCny}。`, textLength }
  }
  return { ok: true, textLength }
}

export type SuperChatConfirmationSnapshot = {
  accountUid: string
  roomId: string
  tierId: string
  amount: number
  text: string
  quoteVersion: string
}

export function detectSuperChatConfirmationStale(
  snapshot: SuperChatConfirmationSnapshot,
  current: {
    accountUid: string
    roomId: string | undefined
    roomPresent: boolean
    tier: SuperChatTierOption | undefined
    text: string
  },
): string | null {
  if (current.accountUid !== snapshot.accountUid) return '当前账号已切换，旧确认已失效，请重新核对。'
  if (!current.roomPresent || current.roomId !== snapshot.roomId) return '目标直播间已变更或移除，旧确认已失效，草稿已保留。'
  if (!current.tier || current.tier.id !== snapshot.tierId) return '档位已变更，请重新核对。'
  if (current.tier.unavailableReason) return `该档位当前不可用：${current.tier.unavailableReason}`
  if (current.tier.amount !== snapshot.amount || current.tier.quoteVersion !== snapshot.quoteVersion) {
    return '醒目留言报价或限制已更新，旧确认已失效，请重新核对。'
  }
  if (current.text.trim() !== snapshot.text.trim()) return '正文内容已修改，请重新核对。'
  return null
}

const receiptTitles = {
  uncertain: '订单结果待核对',
  auditing: '等待平台结果',
  displaying: '留言展示中',
  display_ended: '展示已结束',
  recalled: '留言已撤回',
  revise_required: '需要修改留言',
  rejected: '未能发送',
}

export function superChatReceiptTitle(order: Pick<SuperChatOrderReceipt, 'status' | 'stages'>) {
  const { status, stages } = order
  if (status === 'auditing' && stages.charge.state === 'done') {
    // The platform can show a message before the audit, or hold it for delivery.
    if (stages.display.state === 'active') return '展示中，审核未定'
    if (stages.display.state === 'done') return '展示结束，审核未定'
    if (stages.audit.state === 'done') return '已通过，展示待确认'
    if (stages.audit.state === 'active') return '平台审核中'
    return '已扣费，等待平台结果'
  }
  if (status === 'uncertain' && stages.charge.state !== 'done') return '扣费结果待核对'
  return receiptTitles[status]
}

export function buildSuperChatStages(
  status: SuperChatLifecycleStatus,
  amountLabel: string,
): SuperChatOrderReceipt['stages'] {
  switch (status) {
    case 'auditing':
      return {
        submit: { state: 'done', label: '已受理' },
        charge: { state: 'done', label: `已扣 ${amountLabel}` },
        audit: { state: 'warn', label: '审核延迟中' },
        display: { state: 'pending', label: '待上屏' },
      }
    case 'revise_required':
      return {
        submit: { state: 'done', label: '已受理' },
        charge: { state: 'active', label: '待平台结算' },
        audit: { state: 'warn', label: '需改稿' },
        display: { state: 'pending', label: '未展示' },
      }
    case 'rejected':
      return {
        submit: { state: 'done', label: '已受理' },
        charge: { state: 'warn', label: '以官方账单为准' },
        audit: { state: 'error', label: '已拒绝' },
        display: { state: 'error', label: '未展示' },
      }
    case 'displaying':
      return {
        submit: { state: 'done', label: '已受理' },
        charge: { state: 'done', label: `已扣 ${amountLabel}` },
        audit: { state: 'done', label: '已通过' },
        display: { state: 'active', label: '房间展示中' },
      }
    case 'recalled':
      return {
        submit: { state: 'done', label: '已受理' },
        charge: { state: 'warn', label: '以官方账单为准' },
        audit: { state: 'warn', label: '已撤回' },
        display: { state: 'error', label: '已下线' },
      }
    case 'display_ended':
      return {
        submit: { state: 'done', label: '已受理' },
        charge: { state: 'done', label: `已扣 ${amountLabel}` },
        audit: { state: 'done', label: '已通过' },
        display: { state: 'done', label: '展示结束' },
      }
    case 'uncertain':
    default:
      return {
        submit: { state: 'warn', label: '网络超时' },
        charge: { state: 'error', label: '结果待核对' },
        audit: { state: 'pending', label: '未知' },
        display: { state: 'pending', label: '未知' },
      }
  }
}

function demoStages(status: 'auditing' | 'displaying', amountLabel: string) {
  const stages = buildSuperChatStages(status, amountLabel)
  stages.submit.label = '模拟受理'
  stages.charge.label = `模拟 ${amountLabel}`
  stages.audit.label = status === 'auditing' ? '模拟审核中' : '模拟通过'
  stages.display.label = status === 'auditing' ? '待预览' : '本地预览'
  return stages
}

// ── Built-in Demo Engine (never touches real billing) ────────────────────────
const demoBalances = new Map<string, number>()
const demoBagStock = new Map<string, number>()
const demoGiftOrders = new Map<string, GiftOrderReceipt>()
const demoScOrders = new Map<string, SuperChatOrderReceipt>()

function getDemoBalance(accountUid: string): number {
  const key = accountUid || 'demo-local'
  if (!demoBalances.has(key)) demoBalances.set(key, 2800) // 2800 电池 = ¥280.0
  return demoBalances.get(key)!
}

function getDemoBagCount(accountUid: string, batchId: string, initial: number): number {
  const key = `${accountUid || 'demo-local'}:${batchId}`
  if (!demoBagStock.has(key)) demoBagStock.set(key, initial)
  return demoBagStock.get(key)!
}

export function buildDemoGiftContext(roomId: string, accountUid: string): GiftContextData {
  const balance = getDemoBalance(accountUid)
  const stickStock = getDemoBagCount(accountUid, 'batch-stick-a', 3)
  const heartStock = getDemoBagCount(accountUid, 'batch-heart-b', 12)
  const items: CommerceGiftItem[] = [
    {
      id: 'bag-glowstick',
      name: '应援荧光棒',
      category: 'bag',
      unitPrice: 0,
      unitLabel: '背包',
      glyph: 'spark',
      quickQuantities: [1, 3],
      bagBatchId: 'batch-stick-a',
      bagStock: stickStock,
      bagExpiresLabel: '今日 23:59 到期',
      bagScopeLabel: '全站直播间可用',
      recent: true,
      quoteVersion: `demo-bag-stick-${stickStock}`,
    },
    {
      id: 'bag-heart',
      name: '小心心',
      category: 'bag',
      unitPrice: 0,
      unitLabel: '背包',
      glyph: 'heart',
      quickQuantities: [1, 5, 10],
      bagBatchId: 'batch-heart-b',
      bagStock: heartStock,
      bagExpiresLabel: '3 天后到期',
      bagScopeLabel: '仅限虚拟主播分区',
      recent: true,
      quoteVersion: `demo-bag-heart-${heartStock}`,
    },
    {
      id: 'flower',
      name: '小花花',
      category: 'catalog',
      unitPrice: 1,
      unitLabel: '电池',
      cnyPerUnit: 0.1,
      glyph: 'flower',
      quickQuantities: [1, 10, 50],
      maxQuantity: 99,
      recent: true,
      quoteVersion: 'demo-flower-v1',
    },
    {
      id: 'blindbox-star',
      name: '星光盲盒',
      category: 'blindbox',
      unitPrice: 150,
      unitLabel: '电池',
      cnyPerUnit: 0.1,
      glyph: 'box',
      quickQuantities: [1, 5, 10],
      maxQuantity: 20,
      blindboxNote: '模拟开箱 · 奖品面值以平台结果为准',
      recent: true,
      quoteVersion: 'demo-blindbox-v1',
    },
    {
      id: 'rhythm-storm',
      name: '节奏风暴',
      category: 'catalog',
      unitPrice: 50,
      unitLabel: '电池',
      cnyPerUnit: 0.1,
      glyph: 'mic',
      quickQuantities: [1, 5, 10],
      maxQuantity: 50,
      quoteVersion: 'demo-storm-v1',
    },
    {
      id: 'fan-badge-gift',
      name: '粉丝灯牌',
      category: 'catalog',
      unitPrice: 1,
      unitLabel: '电池',
      cnyPerUnit: 0.1,
      glyph: 'badge',
      quickQuantities: [1],
      maxQuantity: 1,
      unavailableReason: '当前账号未点亮本房粉丝勋章，暂不可送。',
      quoteVersion: 'demo-fan-v1',
    },
  ]
  return {
    mode: 'demo',
    roomId,
    accountUid,
    balance,
    balanceUnit: '电池',
    balanceCnyRate: 0.1,
    items,
    fetchedAt: Date.now(),
  }
}

export function buildDemoSuperChatConfig(roomId: string, accountUid: string): SuperChatConfigData {
  const balanceCny = Number((getDemoBalance(accountUid) * 0.1).toFixed(1))
  const tiers: SuperChatTierOption[] = [
    { id: 'sc-30', amount: 30, currencySymbol: '¥', unitLabel: '元', durationSec: 60, durationLabel: '60s', maxLength: 40, visualTier: 'base', quoteVersion: 'demo-sc-30' },
    { id: 'sc-50', amount: 50, currencySymbol: '¥', unitLabel: '元', durationSec: 120, durationLabel: '2m', maxLength: 50, visualTier: 'base', quoteVersion: 'demo-sc-50' },
    { id: 'sc-100', amount: 100, currencySymbol: '¥', unitLabel: '元', durationSec: 300, durationLabel: '5m', maxLength: 60, visualTier: 'mid', quoteVersion: 'demo-sc-100' },
    { id: 'sc-500', amount: 500, currencySymbol: '¥', unitLabel: '元', durationSec: 1800, durationLabel: '30m', maxLength: 80, visualTier: 'mid', quoteVersion: 'demo-sc-500' },
    { id: 'sc-1000', amount: 1000, currencySymbol: '¥', unitLabel: '元', durationSec: 3600, durationLabel: '1h', maxLength: 90, visualTier: 'high', quoteVersion: 'demo-sc-1000' },
    { id: 'sc-2000', amount: 2000, currencySymbol: '¥', unitLabel: '元', durationSec: 7200, durationLabel: '2h', maxLength: 100, visualTier: 'high', quoteVersion: 'demo-sc-2000' },
  ]
  return {
    mode: 'demo',
    roomId,
    accountUid,
    enabled: true,
    balanceCny,
    tiers,
    fetchedAt: Date.now(),
  }
}

export async function fetchGiftContext(roomId: string, accountUid: string, session: CommerceSession): Promise<GiftContextData> {
  const bridge = checkedBridge(session)
  if (bridge) {
    if (!bridge.getGiftContext) throw new Error('桌面端暂不支持礼物目录读取。')
    const data = await bridge.getGiftContext(roomId, accountUid)
    if (!isCommerceSessionCurrent(session) || data.mode !== session.mode || roomId !== data.roomId || accountUid !== data.accountUid
      || (data.pendingOrder && (data.pendingOrder.roomId !== roomId || data.pendingOrder.accountUid !== accountUid))) {
      throw new Error('消费上下文不符。')
    }
    return data
  }
  if (import.meta.env?.PROD) throw new Error('当前窗口无法连接消费服务。')
  return buildDemoGiftContext(roomId, accountUid)
}

export function canSendGift(session: CommerceSession) {
  const { bridge } = session
  return session.mode === 'demo' || (typeof bridge?.sendGift === 'function'
    && (import.meta.env?.DEV || (typeof bridge.reviewGift === 'function' && typeof bridge.cancelGiftReview === 'function')))
}

export async function submitGiftOrder(
  req: SendGiftRequest,
  meta: { roomName: string; gift: CommerceGiftItem },
  session: CommerceSession,
): Promise<GiftOrderReceipt | PreflightFailure> {
  const bridge = checkedBridge(session)
  if (bridge) {
    if (!bridge.sendGift || !canSendGift(session)) throw new Error('桌面端暂不支持赠送。')
    return bridge.sendGift(req)
  }
  if (import.meta.env?.PROD) throw new Error('当前窗口无法连接消费服务。')
  // Demo idempotency by clientRequestId
  for (const existing of demoGiftOrders.values()) {
    if (existing.clientRequestId === req.clientRequestId && existing.accountUid === req.accountUid && existing.roomId === req.roomId) return existing
  }
  const orderId = `DEMO-GF-${demoGiftOrders.size + 1}`
  const isBag = meta.gift.category === 'bag'
  let remainingBalance = getDemoBalance(req.accountUid)
  if (!Number.isSafeInteger(req.quantity) || req.quantity <= 0 || req.giftId !== meta.gift.id
    || req.expectedUnitPrice !== meta.gift.unitPrice || req.quoteVersion !== meta.gift.quoteVersion
    || req.quantity > (meta.gift.maxQuantity ?? 999) || meta.gift.unavailableReason) {
    throw new Error('模拟商品或数量无效。')
  }
  if (isBag) {
    if (!req.bagBatchId || req.bagBatchId !== meta.gift.bagBatchId) throw new Error('背包批次无效。')
    const key = `${req.accountUid || 'demo-local'}:${req.bagBatchId}`
    const current = getDemoBagCount(req.accountUid, req.bagBatchId, meta.gift.bagStock ?? 0)
    if (current < req.quantity || (meta.gift.bagExpiresAt !== undefined && !(meta.gift.bagExpiresAt > Date.now()))) {
      throw new Error('模拟批次已过期或库存不足。')
    }
    demoBagStock.set(key, current - req.quantity)
  } else {
    const cost = meta.gift.unitPrice * req.quantity
    if (!Number.isSafeInteger(cost) || cost < 0 || cost > remainingBalance) throw new Error('模拟报价异常或余额不足。')
    remainingBalance -= cost
    demoBalances.set(req.accountUid || 'demo-local', remainingBalance)
  }
  const receipt: GiftOrderReceipt = {
    orderId,
    clientRequestId: req.clientRequestId,
    roomId: req.roomId,
    roomName: meta.roomName,
    accountUid: req.accountUid,
    giftId: req.giftId,
    giftName: meta.gift.name,
    bagBatchId: req.bagBatchId,
    category: meta.gift.category,
    platformGiftId: meta.gift.platformGiftId,
    quantity: req.quantity,
    actualCost: isBag ? 0 : meta.gift.unitPrice * req.quantity,
    unitLabel: meta.gift.unitLabel,
    isBag,
    status: 'confirmed',
    message: `仅本地模拟，未向直播间发送礼物，未扣费。`,
    remainingBalance,
    updatedAt: Date.now(),
  }
  demoGiftOrders.set(orderId, receipt)
  return receipt
}

export async function queryGiftOrderStatus(
  orderId: string,
  roomId: string,
  accountUid: string,
  session: CommerceSession,
): Promise<GiftOrderReceipt | null> {
  const bridge = checkedBridge(session)
  if (bridge) {
    if (!bridge.queryGiftOrder) throw new Error('桌面端暂不支持礼物查单。')
    return bridge.queryGiftOrder(orderId, roomId, accountUid)
  }
  if (import.meta.env?.PROD) throw new Error('当前窗口无法连接消费服务。')
  const existing = demoGiftOrders.get(orderId)
  return existing?.accountUid === accountUid && existing.roomId === roomId ? existing : null
}

export async function fetchSuperChatConfig(roomId: string, accountUid: string, session: CommerceSession): Promise<SuperChatConfigData> {
  const bridge = checkedBridge(session)
  if (bridge) {
    if (!bridge.getSuperChatConfig) throw new Error('桌面端暂不支持醒目留言档位读取。')
    const data = await bridge.getSuperChatConfig(roomId, accountUid)
    if (!isCommerceSessionCurrent(session) || data.mode !== session.mode || roomId !== data.roomId || accountUid !== data.accountUid
      || (data.pendingOrder && (data.pendingOrder.roomId !== roomId || data.pendingOrder.accountUid !== accountUid))) {
      throw new Error('消费上下文不符。')
    }
    return data
  }
  if (import.meta.env?.PROD) throw new Error('当前窗口无法连接消费服务。')
  return buildDemoSuperChatConfig(roomId, accountUid)
}

export async function submitSuperChatOrder(
  req: SendSuperChatRequest,
  meta: { roomName: string; tier: SuperChatTierOption },
  session: CommerceSession,
): Promise<SuperChatOrderReceipt | PreflightFailure> {
  const bridge = checkedBridge(session)
  if (bridge) {
    if (!bridge.sendSuperChat) throw new Error('桌面端暂不支持醒目留言发送。')
    return bridge.sendSuperChat(req)
  }
  if (import.meta.env?.PROD) throw new Error('当前窗口无法连接消费服务。')
  for (const existing of demoScOrders.values()) {
    if (existing.clientRequestId === req.clientRequestId && existing.accountUid === req.accountUid && existing.roomId === req.roomId) return existing
  }
  const orderId = `DEMO-SC-${demoScOrders.size + 1}`
  const currentBattery = getDemoBalance(req.accountUid)
  const costBattery = req.amount * 10
  if (!Number.isSafeInteger(req.amount) || req.amount <= 0 || req.amount !== meta.tier.amount
    || req.tierId !== meta.tier.id || req.quoteVersion !== meta.tier.quoteVersion || costBattery > currentBattery) {
    throw new Error('模拟档位异常或余额不足。')
  }
  const nextBattery = currentBattery - costBattery
  demoBalances.set(req.accountUid || 'demo-local', nextBattery)

  const amountLabel = `${meta.tier.currencySymbol}${req.amount}`
  const receipt: SuperChatOrderReceipt = {
    orderId,
    clientRequestId: req.clientRequestId,
    roomId: req.roomId,
    roomName: meta.roomName,
    accountUid: req.accountUid,
    amount: req.amount,
    currencySymbol: meta.tier.currencySymbol,
    durationLabel: meta.tier.durationLabel,
    text: req.text,
    status: 'auditing',
    message: '本地模拟审核中，未真实发送或扣费。点击「模拟核验」查看下一步。',
    stages: demoStages('auditing', amountLabel),
    remainingBalanceCny: Number((nextBattery * 0.1).toFixed(1)),
    updatedAt: Date.now(),
  }
  demoScOrders.set(orderId, receipt)
  return receipt
}

export async function querySuperChatOrderStatus(
  orderId: string,
  roomId: string,
  accountUid: string,
  session: CommerceSession,
): Promise<SuperChatOrderReceipt | null> {
  const bridge = checkedBridge(session)
  if (bridge) {
    if (!bridge.querySuperChatOrder) throw new Error('桌面端暂不支持醒目留言查单。')
    return bridge.querySuperChatOrder(orderId, roomId, accountUid)
  }
  if (import.meta.env?.PROD) throw new Error('当前窗口无法连接消费服务。')
  const existing = demoScOrders.get(orderId)
  if (!existing || existing.accountUid !== accountUid || existing.roomId !== roomId) return null
  if (existing.status === 'auditing') {
    const updated: SuperChatOrderReceipt = {
      ...existing,
      remainingBalanceCny: getDemoBalance(accountUid) / 10,
      status: 'displaying',
      message: '本地模拟展示，未真实发送或扣费。',
      stages: demoStages('displaying', `${existing.currencySymbol}${existing.amount}`),
      updatedAt: Date.now(),
    }
    demoScOrders.set(orderId, updated)
    return updated
  }
  return existing
}
