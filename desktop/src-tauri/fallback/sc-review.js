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
  function renderGift(data, bag) {
    const sheet = el('sheet')
    document.title = 'OpenVUP DD · 核对赠送'
    sheet.classList.add('gift')
    sheet.setAttribute('aria-label', '核对赠送')
    sheet.setAttribute('aria-description', '确认后立即向 B 站提交本次赠送，关闭或超时不发送。')
    sheet.querySelector('.left').setAttribute('aria-label', '核对双方身份和礼物')
    el('quoteCard').setAttribute('aria-label', '本次赠送')
    el('text').textContent = data.gift
    const quantity = document.createElement('strong')
    quantity.textContent = ' × ' + number(data.quantity)
    el('text').append(quantity)
    const detail = document.createElement('span')
    const blind = data.category === 'blindbox'
    if (bag) {
      sheet.classList.add('bag')
      const expiry = data.expiry
        ? new Date(data.expiry).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' }) + ' 到期'
        : data.expiryLabel || '有效期未知'
      detail.textContent = '批次 ' + data.batch + '\n' + expiry + ' · ' + data.scope
      const note = document.createElement('span')
      note.textContent = '仅扣库存，不自动补买'
      note.className = 'stock-note'
      el('wallet').append(note)
      sheet.querySelector('.bill').setAttribute('aria-label', '本次赠送与剩余库存')
      sheet.querySelector('.right').setAttribute('aria-label', '库存与确认')
      sheet.querySelector('.payer').setAttribute('aria-label', '赠送账号')
      el('uid').title = '赠送账号 UID'
      el('share').setAttribute('aria-label', '赠送占本批库存的比例')
      el('price').textContent = '背包 ×' + number(data.quantity)
      approve.title = '仅扣减此批背包库存'
    } else {
      detail.textContent = number(data.unit) + ' 电池 / 个'
      if (blind) detail.textContent += '\n奖品面值以开箱结果为准'
    }
    el('text').append(detail)
    el('count').textContent = '#' + data.giftId
    el('duration').parentElement.removeAttribute('title')
    el('duration').textContent = bag ? '背包' : blind ? '盲盒' : '礼物'
    approve.textContent = bag ? '确认赠送' : '确认支付并赠送'
  }
  function renderBill(data, bag) {
    const available = bag ? data.stock : data.balance
    const spend = bag ? data.quantity : data.batteries
    if (!Number.isFinite(available) || !(spend > 0 && spend <= available)) throw Error('无效报价')
    if (!bag) {
      el('price').textContent = '¥' + number(data.amount)
      el('payment').textContent = number(spend)
    }
    const after = available - spend
    const balance = el('balance')
    balance.textContent = (bag ? '库存 ' : '') + number(available) + ' → '
    const strong = document.createElement('strong')
    strong.textContent = number(after)
    balance.append(strong)
    el('wallet').title = bag ? '本批库存 ' + number(available) + ' → ' + number(after)
      : '余额 ' + number(available) + ' → ' + number(after) + ' 电池（¥' + number(available / 10) + ' → ¥' + number(after / 10) + '）'
    el('share').max = available
    el('share').value = spend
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
    const gift = data.kind === 'gift'
    const bag = gift && data.category === 'bag'
    if (gift) {
      renderGift(data, bag)
    } else {
      el('text').textContent = data.text
      el('duration').textContent = data.duration.replace(/^(\d+)m$/, '$1 分钟')
        .replace(/^(\d+)s$/, '$1 秒').replace(/^(\d+)h$/, '$1 小时')
      approve.textContent = '确认支付'
    }
    renderBill(data, bag)
    if (el('text').scrollHeight > el('text').clientHeight) {
      el('text').tabIndex = 0
      el('count').textContent = (gift ? el('count').textContent : data.text.length + ' 字') + ' · 可滚动'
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
