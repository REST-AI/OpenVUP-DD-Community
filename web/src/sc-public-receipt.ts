import { deliveredDuringReview } from './commerce-orders.ts'
import { createSignal } from 'solid-js'
import type { SuperChatOrderReceipt } from './commerce-types.ts'
import type { SuperChat } from './live-danmaku.ts'

// One open receipt per workbench. This transient marker neither creates a feed
// item nor changes the order's status when a broadcast arrives.
type Marker = {
  id: string
  roomId: string
  uid: string
  amount: number
  sender: string
  text: string
  visual: 'base' | 'mid' | 'high'
  origin: HTMLElement
  animated: boolean
  onObserved: () => void
  onLanded?: () => void
}
const [marker, setMarker] = createSignal<Marker>()

export function displayedMessageId(order: SuperChatOrderReceipt | null) {
  if (!order || !order.messageId || !/^[1-9]\d*$/.test(order.messageId)
    || order.orderId === order.clientRequestId || order.stages.submit.state !== 'done'
    || order.stages.charge.state !== 'done') return
  const approved = order.stages.audit.state === 'done'
    && ((order.status === 'displaying' && order.stages.display.state === 'active')
      || (order.status === 'display_ended' && order.stages.display.state === 'done'))
  if (!approved && !deliveredDuringReview(order)) return
  return `sc:${order.roomId}:${order.messageId}`
}

export function markOpenReceipt(
  id: string,
  order: SuperChatOrderReceipt,
  origin: HTMLElement,
  sender: string,
  onObserved: () => void,
  onLanded?: () => void,
) {
  const visual: Marker['visual'] = order.amount >= 1000 ? 'high' : order.amount >= 100 ? 'mid' : 'base'
  const next: Marker = {
    id,
    roomId: order.roomId,
    uid: order.accountUid,
    amount: order.amount,
    sender,
    text: order.text,
    visual,
    origin,
    animated: false,
    onObserved,
    onLanded,
  }
  setMarker(next)
  return () => setMarker(current => current === next ? undefined : current)
}

export function matchingReceipt(message: SuperChat) {
  const current = marker()
  if (current && current.id === message.id && current.roomId === message.roomId
    && current.uid === message.senderUid && current.amount === message.amount) return current
}

// Match retained history too. A short card can expire or leave the collapsed
// stack before the native getMessage reply arrives.
export function observedReceipt(messages: readonly SuperChat[]) {
  if (marker() && messages.some(message => matchingReceipt(message))) return marker()
}

export function animateReceipt(current: Marker, badge: HTMLElement) {
  let chip: HTMLElement | undefined
  let flight: Animation | undefined
  let settleTimer: number | undefined
  const scheduleReturn = (delay: number) => {
    if (!current.onLanded) return
    settleTimer = window.setTimeout(() => {
      if (marker() === current) current.onLanded?.()
    }, delay)
  }
  // A newer card can push this one out of the collapsed stack. Its next
  // mount still needs to finish the receipt, without replaying the flight.
  if (current.animated || matchMedia('(prefers-reduced-motion: reduce)').matches || !badge.animate) {
    scheduleReturn(650)
    return () => { if (settleTimer !== undefined) clearTimeout(settleTimer) }
  }
  const frame = requestAnimationFrame(() => {
    if (!current.origin.isConnected || !badge.isConnected) return
    current.animated = true
    const from = current.origin.getBoundingClientRect()
    const cardTarget = badge.closest('.sc-card')?.getBoundingClientRect() ?? badge.getBoundingClientRect()
    const stack = badge.closest('.sc-stack-cards')?.getBoundingClientRect()
    if (!stack || cardTarget.top < stack.top - 4 || cardTarget.bottom > stack.bottom + 4 || !cardTarget.width || !from.width) {
      scheduleReturn(650)
      return
    }
    const cardW = 224
    const startX = from.left + from.width * 0.5 - cardW * 0.5
    const startY = from.top - 10
    const endX = cardTarget.left + Math.max(0, (cardTarget.width - cardW) * 0.5)
    const endY = cardTarget.top + 4
    const ctrlX = Math.max(startX, endX) + 48
    const ctrlY = Math.min(startY, endY) + (startY - endY) * 0.34
    const sample = (t: number) => {
      const inv = 1 - t
      return {
        x: inv * inv * startX + 2 * inv * t * ctrlX + t * t * endX,
        y: inv * inv * startY + 2 * inv * t * ctrlY + t * t * endY,
      }
    }

    chip = document.createElement('div')
    chip.ariaHidden = 'true'
    chip.className = `sc-flight-card is-sc-${current.visual}`
    const top = document.createElement('div')
    top.className = 'sc-flight-card-top'
    const who = document.createElement('span')
    who.className = 'sc-flight-card-who'
    const av = document.createElement('span')
    av.className = 'sc-flight-card-avatar'
    av.textContent = Array.from(current.sender)[0] ?? '·'
    const name = document.createElement('span')
    name.textContent = current.sender
    who.append(av, name)
    const amt = document.createElement('span')
    amt.className = 'sc-flight-card-amt mono'
    amt.textContent = `¥${current.amount}`
    top.append(who, amt)
    const msg = document.createElement('div')
    msg.className = 'sc-flight-card-msg'
    msg.textContent = current.text.replace(/\s+/g, ' ')
    chip.append(top, msg)
    document.body.appendChild(chip)

    const p22 = sample(0.22)
    const p50 = sample(0.50)
    const p80 = sample(0.80)
    flight = chip.animate([
      { transform: `translate3d(${startX}px, ${startY}px, 0) scale(0.90)`, opacity: 0.3 },
      { transform: `translate3d(${p22.x}px, ${p22.y}px, 0) scale(1.04)`, opacity: 1, offset: 0.20 },
      { transform: `translate3d(${p50.x}px, ${p50.y}px, 0) scale(1.05)`, opacity: 1, offset: 0.54 },
      { transform: `translate3d(${p80.x}px, ${p80.y}px, 0) scale(1.00)`, opacity: 1, offset: 0.84 },
      { transform: `translate3d(${endX}px, ${endY}px, 0) scale(0.96)`, opacity: 0.85 },
    ], { duration: 760, easing: 'cubic-bezier(0.32, 0.08, 0.24, 1)', fill: 'forwards' })
    flight.onfinish = () => {
      chip?.remove()
      scheduleReturn(620)
    }
    flight.oncancel = () => chip?.remove()
    badge.animate([{ opacity: 0 }, { opacity: 1 }], { delay: 620, duration: 160, fill: 'backwards' })
  })
  return () => {
    cancelAnimationFrame(frame)
    if (settleTimer !== undefined) clearTimeout(settleTimer)
    if (flight) {
      flight.onfinish = flight.oncancel = null
      flight.cancel()
    }
    chip?.remove()
  }
}
