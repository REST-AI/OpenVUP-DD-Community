(() => {
  'use strict'
  const el = id => document.getElementById(id)
  const invoke = action => window.__TAURI_INTERNALS__.invoke('dd_sc_review', { action })
  const number = n => n.toLocaleString('zh-CN', { maximumFractionDigits: 3 })
  const approve = el('approve')
  const cancel = el('cancel')
  const ring = el('ttlRing')
  const RING_C = 37.7
  let settled = false
  let interval, expiresAt, lastSecond
  let totalMs = 180000

  const close = async action => {
    if (settled) return
    settled = approve.disabled = cancel.disabled = true
    clearInterval(interval)
    try {
      await invoke(action)
    } catch {
      el('notice').textContent = '核对页已失效，请返回发送面板核对。'
      await invoke('cancel').catch(() => {})
    }
  }
  cancel.addEventListener('click', () => close('cancel'))
  approve.addEventListener('click', event => {
    if (event.isTrusted && !approve.disabled && document.hasFocus() && performance.now() < expiresAt) {
      void close('approve')
    }
  })
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') void close('cancel')
    // Enter from the editor (including an auto-repeat) must never pay.
    if (event.key === 'Enter' || event.repeat) event.preventDefault()
  })
  function updateTime() {
    const ms = Math.max(0, expiresAt - performance.now())
    const left = Math.ceil(ms / 1000)
    if (left === lastSecond) return
    lastSecond = left
    el('timer').textContent = Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0')
    if (ring) {
      const ratio = Math.max(0, Math.min(1, ms / totalMs))
      ring.style.strokeDashoffset = String((1 - ratio) * RING_C)
    }
    el('expiry').classList.toggle('urgent', left <= 30 && left > 0)
    if (left === 0) {
      clearInterval(interval)
      approve.disabled = true
      el('notice').textContent = '报价已过期，请返回重核。'
      el('expiry').className = 'expired'
      cancel.textContent = '返回重核'
    }
  }
  async function open() {
    const data = await invoke('read')
    if (!(data.remainingMs > 0) || settled) return close('cancel')
    totalMs = Math.max(180000, data.remainingMs)
    expiresAt = performance.now() + data.remainingMs
    document.documentElement.dataset.theme = data.theme
    el('sheet').className = data.amount >= 1000 ? 'high' : data.amount >= 100 ? 'mid' : 'base'
    el('account').textContent = el('account').title = data.account
    el('payerAvatar').textContent = Array.from(data.account)[0] || '·'
    el('anchorAvatar').textContent = Array.from(data.anchor)[0] || '·'
    el('uid').textContent = data.uid
    el('anchor').textContent = data.anchor
    el('anchorUid').textContent = data.anchorUid
    el('room').textContent = data.room
    if (data.canonicalRoom !== data.room) el('canonical').textContent = '→ ' + data.canonicalRoom
    el('text').textContent = data.text
    el('duration').textContent = data.duration.replace(/^(\d+)m$/, '$1 分钟')
      .replace(/^(\d+)s$/, '$1 秒').replace(/^(\d+)h$/, '$1 小时')
    el('price').textContent = '¥' + number(data.amount)
    el('payment').textContent = number(data.batteries)
    const afterBal = Math.max(0, data.balance - data.batteries)
    const balEl = el('balance')
    balEl.textContent = ''
    balEl.append(document.createTextNode(number(data.balance) + ' → '))
    const afterStrong = document.createElement('strong')
    afterStrong.textContent = number(afterBal)
    balEl.append(afterStrong)
    el('wallet').title = `余额 ${number(data.balance)} → ${number(afterBal)} 电池（¥${number(data.balance / 10)} → ¥${number(afterBal / 10)}）`
    el('share').max = Math.max(1, data.balance)
    el('share').value = Math.min(data.balance, data.batteries)
    approve.textContent = '确认支付'
    if (el('text').scrollHeight > el('text').clientHeight) {
      el('text').tabIndex = 0
      el('count').textContent = data.text.length + ' 字 · 可滚动'
    }
    updateTime()
    await invoke('ready')
    if (settled) return
    cancel.focus()
    interval = setInterval(updateTime, 250)
    // The host verifies the same deadline and a minimum foreground viewing time.
    setTimeout(() => { if (!settled && performance.now() < expiresAt) approve.disabled = false }, 500)
  }
  void open().catch(() => close('cancel'))
})()
