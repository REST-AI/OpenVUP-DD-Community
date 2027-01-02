import type { CommerceMode, GiftOrderReceipt, PreflightFailure, SuperChatOrderReceipt } from './commerce-types.ts'

type Receipt = GiftOrderReceipt | SuperChatOrderReceipt
type Action = 'submit' | 'query'
type Observer<T> = (receipt: T | null, busy: boolean, action?: Action) => void

function sameRequest(request: Receipt, result: Receipt | PreflightFailure) {
  return request.clientRequestId === result.clientRequestId
    && request.accountUid === result.accountUid && request.roomId === result.roomId
}

// Mirror the native journal, including 0.8.0 records. A display is not an
// audit verdict, and a public broadcast alone can never release a payment.
export function deliveredDuringReview(order: SuperChatOrderReceipt) {
  return order.status === 'auditing' && order.orderId !== order.clientRequestId
    && typeof order.orderId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(order.orderId) && order.orderId !== '0'
    && order.stages.submit.state === 'done' && order.stages.charge.state === 'done'
    && order.stages.audit.state === 'warn' && ['active', 'done'].includes(order.stages.display.state)
}

function needsResolution(order: Receipt) {
  return order.status === 'uncertain' || order.status === 'broadcast_delayed'
    || (order.status === 'auditing' && !deliveredDuringReview(order))
}

export function matches(request: Receipt, result: Receipt): boolean {
  if (!result.orderId || !sameRequest(request, result)
    || (request.orderId !== request.clientRequestId && result.orderId !== request.orderId)) return false
  if ('giftId' in request) {
    return 'giftId' in result && request.giftId === result.giftId && request.quantity === result.quantity
      && (request.bagBatchId === undefined || request.bagBatchId === result.bagBatchId)
      && (request.canonicalRoomId === undefined || request.canonicalRoomId === result.canonicalRoomId)
      && (request.anchorUid === undefined || request.anchorUid === result.anchorUid)
      && (request.platformGiftId === undefined || request.platformGiftId === result.platformGiftId)
      && (request.category === undefined || request.category === result.category)
      && request.isBag === result.isBag && request.unitLabel === result.unitLabel
      && (result.status === 'rejected' || request.actualCost === result.actualCost)
      && ['confirmed', 'broadcast_delayed', 'rejected', 'uncertain'].includes(result.status)
  }
  return 'amount' in result && (!request.messageId || request.messageId === result.messageId)
    && request.amount === result.amount && request.text === result.text
    && request.currencySymbol === result.currencySymbol && Boolean(result.stages?.submit && result.stages?.charge
      && result.stages?.audit && result.stages?.display)
    && ['auditing', 'revise_required', 'displaying', 'recalled', 'display_ended', 'rejected', 'uncertain'].includes(result.status)
}

// In production only the native service knows when consent was given and a POST
// became possible. An earlier WebView write would lock a cancelled dialog across
// restarts. Development bridges emulate the native journal in localStorage.
function useWebJournal(mode: CommerceMode) {
  return mode === 'bridge' && !import.meta.env?.PROD
}

export class CommerceOrders<T extends Receipt> {
  private readonly pending = new Map<string, T>()
  // A settled response can arrive while another recipient is being viewed.
  // Deliver it once on return, without reopening a payment or persisting it.
  private readonly unseen = new Map<string, T>()
  private readonly busy = new Map<string, Action>()
  private readonly lateSubmissions = new Map<string, T>()
  private readonly observers = new Map<string, Set<Observer<T>>>()
  private readonly kind: 'gift' | 'superchat'

  constructor(kind: 'gift' | 'superchat') {
    this.kind = kind
  }

  private key(mode: CommerceMode, uid: string, room: string) {
    return 'openvup-dd:commerce-pending:v2:' + JSON.stringify([mode, this.kind, uid, room])
  }

  private validatePending(receipt: T) {
    const required = (s: unknown) => typeof s === 'string' && s.trim().length > 0
    if (!receipt || !required(receipt.clientRequestId) || !required(receipt.orderId)
      || !required(receipt.accountUid) || !required(receipt.roomId)
      || (this.kind === 'gift') !== ('giftId' in receipt)
      || !['uncertain', 'auditing', 'broadcast_delayed'].includes(receipt.status)
      || !matches(receipt, receipt)
      || ('giftId' in receipt
        ? !required(receipt.giftId) || !Number.isSafeInteger(receipt.quantity) || receipt.quantity <= 0
          || !Number.isFinite(receipt.actualCost) || receipt.actualCost < 0 || typeof receipt.isBag !== 'boolean'
        : !required(receipt.text) || !Number.isSafeInteger(receipt.amount) || receipt.amount <= 0)) {
      throw new Error('待核对记录异常，已阻止提交。')
    }
  }

  private saved(key: string): T | null {
    const raw = localStorage.getItem(key)
    if (raw === null) return null
    const saved = JSON.parse(raw) as T
    this.validatePending(saved)
    if (this.key('bridge', saved.accountUid, saved.roomId) !== key) {
      throw new Error('待核对记录与账号或房间不符。')
    }
    return needsResolution(saved) ? saved : null
  }

  private read(mode: CommerceMode, key: string): T | null {
    const entry = this.pending.get(key)
    if (!useWebJournal(mode) || this.busy.has(key)) return entry ?? null
    return this.saved(key) ?? entry ?? null
  }

  // Recover a native journal even after WebView storage eviction. Do not
  // replace an in-flight submission with a stale context response.
  restore(mode: CommerceMode, receipt: T) {
    if (mode !== 'bridge') return
    this.validatePending(receipt)
    if (!needsResolution(receipt)) return
    const key = this.key(mode, receipt.accountUid, receipt.roomId)
    if (this.busy.has(key) || this.read(mode, key)) return
    if (useWebJournal(mode)) localStorage.setItem(key, JSON.stringify(receipt))
    this.pending.set(key, receipt)
    for (const observer of this.observers.get(key) ?? []) observer(receipt, false)
  }

  watch(mode: CommerceMode, uid: string, room: string, observer: Observer<T>) {
    const key = this.key(mode, uid, room)
    const listeners = this.observers.get(key) ?? new Set<Observer<T>>()
    let current: T | null
    try {
      current = this.read(mode, key) ?? this.unseen.get(key) ?? null
      this.unseen.delete(key)
    } catch {
      observer(null, true) // Fail closed when the journal is unavailable.
      return
    }
    listeners.add(observer)
    this.observers.set(key, listeners)
    observer(current, this.busy.has(key), this.busy.get(key))
    return () => {
      listeners.delete(observer)
      if (!listeners.size) this.observers.delete(key)
    }
  }

  private storeResult(mode: CommerceMode, key: string, result: T) {
    const unresolved = needsResolution(result)
    if (unresolved) this.pending.set(key, result)
    else this.pending.delete(key)
    if (useWebJournal(mode)) {
      try {
        // Another window may have submitted a new order while this window
        // was checking an older display status. Its journal belongs to it.
        const saved = this.saved(key)
        if (saved && !matches(saved, result)) {
          this.pending.set(key, saved)
          result = saved
        } else if (unresolved) localStorage.setItem(key, JSON.stringify(result))
        else if (saved) localStorage.removeItem(key)
      } catch {
        // Do not erase an unreadable journal.
      }
    }
    const listeners = this.observers.get(key)
    if (!listeners?.size && !this.pending.has(key)) this.unseen.set(key, result)
    for (const observer of listeners ?? []) observer(result, false)
  }

  async run(mode: CommerceMode, action: Action, original: T, dispatch: () => Promise<T | PreflightFailure | null>) {
    const key = this.key(mode, original.accountUid, original.roomId)
    if (this.busy.has(key)) return
    const notify = (value: T, busy: boolean) => {
      for (const observer of this.observers.get(key) ?? []) observer(value, busy, busy ? action : undefined)
    }
    const trackingDisplay = action === 'query' && 'stages' in original
      && (deliveredDuringReview(original) || ['displaying', 'display_ended', 'recalled'].includes(original.status))
    try {
      const current = this.read(mode, key)
      if (action === 'query' ? (current ? !matches(current, original) : !trackingDisplay) : current) {
        if (current) notify(current, false)
        return
      }
      if (useWebJournal(mode) && !trackingDisplay) localStorage.setItem(key, JSON.stringify(original))
    } catch {
      throw new Error('无法保存待核对记录，已阻止提交。')
    }
    this.unseen.delete(key)
    this.pending.set(key, original)
    this.busy.set(key, action)
    let timer: ReturnType<typeof setTimeout> | undefined
    let result = original
    try {
      notify(original, true)
      const request = dispatch().then((response): T => {
        // Only a native preflight failure can positively rule out a POST.
        // IPC failures and unrecognized responses always retain the lock.
        if (response && 'notSubmitted' in response) {
          if (action !== 'submit' || !sameRequest(original, response) || 'status' in response
            || typeof response.notSubmitted !== 'string' || !response.notSubmitted.trim()) return original
          const rejected = { ...original, status: 'rejected', message: response.notSubmitted, updatedAt: Date.now() } as T
          if ('stages' in rejected) rejected.stages = {
            submit: { state: 'error', label: '未提交' }, charge: { state: 'pending', label: '未扣费' },
            audit: { state: 'pending', label: '未审核' }, display: { state: 'pending', label: '未展示' },
          }
          return rejected
        }
        return response && matches(original, response) ? response : original
      })
      const response = await Promise.race([
        request,
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 20_000) }),
      ])
      if (response) result = response
      else if (action === 'submit') {
        // A platform response can outlive the panel timeout. A late result may
        // resolve only this same, still-unresolved request, never a newer one.
        void request.then(late => {
          const pending = this.pending.get(key)
          if (late === original || pending?.status !== 'uncertain' || !matches(pending, late)) return
          if (this.busy.has(key)) this.lateSubmissions.set(key, late)
          else this.storeResult(mode, key, late)
        }).catch(() => {})
      }
    } catch {
      // Network errors and unverified receipts leave the original request locked.
    } finally {
      clearTimeout(timer)
      this.busy.delete(key)
      // The first response may arrive while a read-only query is pending.
      // A settled query takes precedence over that older response.
      const late = this.lateSubmissions.get(key)
      this.lateSubmissions.delete(key)
      if (late && result.status === 'uncertain' && matches(result, late)) result = late
      this.storeResult(mode, key, result)
    }
  }
}

export const giftOrders = new CommerceOrders<GiftOrderReceipt>('gift')
export const superChatOrders = new CommerceOrders<SuperChatOrderReceipt>('superchat')
