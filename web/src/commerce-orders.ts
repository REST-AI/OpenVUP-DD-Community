import type { CommerceMode, GiftOrderReceipt, SuperChatOrderReceipt } from './commerce-types.ts'

type Receipt = GiftOrderReceipt | SuperChatOrderReceipt
type Observer<T> = (receipt: T | null, busy: boolean) => void

function matches(request: Receipt, result: Receipt): boolean {
  if (!result.orderId || request.clientRequestId !== result.clientRequestId
    || request.accountUid !== result.accountUid || request.roomId !== result.roomId
    || (request.orderId !== request.clientRequestId && result.orderId !== request.orderId)) return false
  if ('giftId' in request) {
    return 'giftId' in result && request.giftId === result.giftId && request.quantity === result.quantity
      && request.isBag === result.isBag && request.unitLabel === result.unitLabel
      && (result.status === 'rejected' || request.actualCost === result.actualCost)
      && ['confirmed', 'broadcast_delayed', 'rejected', 'uncertain'].includes(result.status)
  }
  return 'amount' in result && request.amount === result.amount && request.text === result.text
    && request.currencySymbol === result.currencySymbol && Boolean(result.stages?.submit && result.stages?.charge
      && result.stages?.audit && result.stages?.display)
    && ['auditing', 'revise_required', 'displaying', 'recalled', 'display_ended', 'rejected', 'uncertain'].includes(result.status)
}

// Demo receipts have exactly the lifetime of the in-memory demo engine. Bridge
// requests are journalled before dispatch, including when the panel is closed.
export class CommerceOrders<T extends Receipt> {
  private readonly pending = new Map<string, T>()
  private readonly busy = new Set<string>()
  private readonly observers = new Map<string, Set<Observer<T>>>()
  private readonly kind: 'gift' | 'superchat'

  constructor(kind: 'gift' | 'superchat') {
    this.kind = kind
  }

  private key(mode: CommerceMode, uid: string, room: string) {
    return 'openvup-dd:commerce-pending:v2:' + JSON.stringify([mode, this.kind, uid, room])
  }

  private read(mode: CommerceMode, key: string): T | null {
    const entry = this.pending.get(key)
    if (entry || mode === 'demo') return entry ?? null
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const saved = JSON.parse(raw) as T
    if (!saved.clientRequestId || this.key(mode, saved.accountUid, saved.roomId) !== key
      || (this.kind === 'gift') !== ('giftId' in saved) || !matches(saved, saved)) {
      throw new Error('待核对记录异常，已阻止提交。')
    }
    return saved
  }

  watch(mode: CommerceMode, uid: string, room: string, observer: Observer<T>) {
    const key = this.key(mode, uid, room)
    const listeners = this.observers.get(key) ?? new Set<Observer<T>>()
    let current: T | null
    try {
      current = this.read(mode, key)
    } catch {
      observer(null, true) // Fail closed when the journal is unavailable.
      return
    }
    listeners.add(observer)
    this.observers.set(key, listeners)
    observer(current, this.busy.has(key))
    return () => {
      listeners.delete(observer)
      if (!listeners.size) this.observers.delete(key)
    }
  }

  async run(mode: CommerceMode, action: 'submit' | 'query', original: T, dispatch: () => Promise<T | null>) {
    const key = this.key(mode, original.accountUid, original.roomId)
    if (this.busy.has(key)) return
    const notify = (value: T, busy: boolean) => {
      for (const observer of this.observers.get(key) ?? []) observer(value, busy)
    }
    try {
      const current = this.read(mode, key)
      if (action === 'query' ? !current || !matches(current, original) : current) {
        if (current) notify(current, false)
        return
      }
      if (mode === 'bridge') localStorage.setItem(key, JSON.stringify(original))
    } catch {
      throw new Error('无法保存待核对记录，已阻止提交。')
    }
    this.pending.set(key, original)
    this.busy.add(key)
    let timer: ReturnType<typeof setTimeout> | undefined
    let result = original
    try {
      notify(original, true)
      const response = await Promise.race([
        dispatch(),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 20_000) }),
      ])
      if (response && matches(original, response)) result = response
    } catch {
      // Network errors and unverified receipts leave the original request locked.
    } finally {
      clearTimeout(timer)
      this.busy.delete(key)
      const unresolved = ['uncertain', 'auditing', 'broadcast_delayed'].includes(result.status)
      if (unresolved) this.pending.set(key, result)
      else this.pending.delete(key)
      if (mode === 'bridge') {
        try {
          if (unresolved) localStorage.setItem(key, JSON.stringify(result))
          else localStorage.removeItem(key)
        } catch {
          // The original request remains on disk for reconciliation after restart.
        }
      }
      notify(result, false)
    }
  }
}

export const giftOrders = new CommerceOrders<GiftOrderReceipt>('gift')
export const superChatOrders = new CommerceOrders<SuperChatOrderReceipt>('superchat')
