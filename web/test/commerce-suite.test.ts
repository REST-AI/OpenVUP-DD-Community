import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  buildDemoGiftContext,
  buildDemoSuperChatConfig,
  buildSuperChatStages,
  createClientRequestId,
  detectGiftConfirmationStale,
  detectSuperChatConfirmationStale,
  formatCommerceRoomLabel,
  openCommerceSession,
  queryGiftOrderStatus,
  querySuperChatOrderStatus,
  resolveCommerceAccount,
  submitGiftOrder,
  submitSuperChatOrder,
  superChatDraftKey,
  superChatReceiptTitle,
  validateGiftSelection,
  validateSuperChatDraft,
} from '../src/commerce-client.ts'
import { CommerceOrders } from '../src/commerce-orders.ts'
import type { CommerceAccountView, DesktopCommerceBridge, GiftOrderReceipt, SuperChatOrderReceipt } from '../src/commerce-types.ts'
import type { ComposerRoom } from '../src/composer-types.ts'

const signedInAccount: CommerceAccountView = { uid: '42001', name: '小林', signedIn: true }
const signedOutAccount: CommerceAccountView = { uid: '', name: '未登录', signedIn: false, reason: '请先登录本机 B 站账号。' }

const sampleRooms: readonly ComposerRoom[] = [
  { roomId: 'r1', biliId: '24101', name: '星野澪', live: true },
  { roomId: 'r2', biliId: '24103', name: '青禾', live: true },
  { roomId: 'r3', biliId: '24104', name: '青禾', live: true },
]

test('local preview IDs survive a WebView that rejects randomUUID calls', t => {
  t.mock.method(globalThis.crypto, 'randomUUID', () => { throw new Error('Restricted') })
  assert.match(createClientRequestId('gift'), /^gift-[a-z0-9]+-[a-z0-9]+$/)
  assert.match(createClientRequestId('sc'), /^sc-[a-z0-9]+-[a-z0-9]+$/)
})

test('formatCommerceRoomLabel disambiguates duplicate names and flags removed rooms', () => {
  assert.equal(formatCommerceRoomLabel(sampleRooms, '24101'), '星野澪')
  assert.equal(formatCommerceRoomLabel(sampleRooms, '24103'), '青禾 24103')
  assert.equal(formatCommerceRoomLabel(sampleRooms, '24104'), '青禾 24104')
  assert.equal(formatCommerceRoomLabel(sampleRooms, '99999'), '已移除 99999')
})

test('superChatDraftKey isolates drafts by accountUid and roomId', () => {
  assert.equal(superChatDraftKey('42001', '24103'), '42001:24103')
  assert.notEqual(superChatDraftKey('42001', '24103'), superChatDraftKey('42001', '24104'))
  assert.notEqual(superChatDraftKey('42001', '24103'), superChatDraftKey('42002', '24103'))
})

test('validateGiftSelection blocks signed-out, removed room, unavailable gift, bag overstock and low balance', () => {
  const ctx = buildDemoGiftContext('24101', 'unit-acct-1')
  const bagStick = ctx.items.find(i => i.id === 'bag-glowstick')!
  const blindbox = ctx.items.find(i => i.id === 'blindbox-star')!
  const unavailable = ctx.items.find(i => i.id === 'fan-badge-gift')!

  const outRes = validateGiftSelection({
    account: signedOutAccount,
    roomPresent: true,
    roomRemovedAfterLock: false,
    gift: blindbox,
    quantity: 1,
    balance: 2800,
    balanceUnit: '电池',
  })
  assert.equal(outRes.ok, false)

  const removedRes = validateGiftSelection({
    account: signedInAccount,
    roomPresent: true,
    roomRemovedAfterLock: true,
    gift: blindbox,
    quantity: 1,
    balance: 2800,
    balanceUnit: '电池',
  })
  assert.equal(removedRes.ok, false)

  const unavailRes = validateGiftSelection({
    account: signedInAccount,
    roomPresent: true,
    roomRemovedAfterLock: false,
    gift: unavailable,
    quantity: 1,
    balance: 2800,
    balanceUnit: '电池',
  })
  assert.equal(unavailRes.ok, false)
  assert.match(unavailRes.reason, /粉丝勋章/)

  // Bag never auto-purchases when requested quantity exceeds stock
  const bagOver = validateGiftSelection({
    account: signedInAccount,
    roomPresent: true,
    roomRemovedAfterLock: false,
    gift: bagStick,
    quantity: (bagStick.bagStock ?? 3) + 1,
    balance: 99999,
    balanceUnit: '电池',
  })
  assert.equal(bagOver.ok, false)
  assert.match(bagOver.reason, /不会自动转为付费购买/)

  const lowBal = validateGiftSelection({
    account: signedInAccount,
    roomPresent: true,
    roomRemovedAfterLock: false,
    gift: blindbox,
    quantity: 2,
    balance: 200,
    balanceUnit: '电池',
  })
  assert.equal(lowBal.ok, false)
  assert.match(lowBal.reason, /余额不足/)

  const valid = validateGiftSelection({
    account: signedInAccount,
    roomPresent: true,
    roomRemovedAfterLock: false,
    gift: blindbox,
    quantity: 2,
    balance: 2800,
    balanceUnit: '电池',
  })
  assert.equal(valid.ok, true)
  if (valid.ok) assert.equal(valid.actualCost, 300)
})

test('detectGiftConfirmationStale invalidates on account, room, price/quote, stock or quantity drift', () => {
  const ctx = buildDemoGiftContext('24101', 'unit-acct-2')
  const blindbox = ctx.items.find(i => i.id === 'blindbox-star')!
  const snap = {
    accountUid: '42001',
    roomId: '24101',
    giftId: blindbox.id,
    quantity: 1,
    unitPrice: blindbox.unitPrice,
    quoteVersion: blindbox.quoteVersion,
  }
  assert.equal(
    detectGiftConfirmationStale(snap, { accountUid: '42001', roomId: '24101', roomPresent: true, gift: blindbox, quantity: 1 }),
    null,
  )
  assert.match(
    detectGiftConfirmationStale(snap, { accountUid: '99999', roomId: '24101', roomPresent: true, gift: blindbox, quantity: 1 }) ?? '',
    /账号已切换/,
  )
  assert.match(
    detectGiftConfirmationStale(snap, { accountUid: '42001', roomId: '24104', roomPresent: true, gift: blindbox, quantity: 1 }) ?? '',
    /消费目标房间已变化/,
  )
  assert.match(
    detectGiftConfirmationStale(snap, {
      accountUid: '42001',
      roomId: '24101',
      roomPresent: true,
      gift: { ...blindbox, unitPrice: 180, quoteVersion: 'v2' },
      quantity: 1,
    }) ?? '',
    /报价已更新/,
  )
})

test('validateSuperChatDraft and detectSuperChatConfirmationStale enforce length, balance and drift protection', () => {
  const cfg = buildDemoSuperChatConfig('24101', 'unit-acct-3')
  const tier30 = cfg.tiers[0]
  assert.equal(
    validateSuperChatDraft({
      account: signedInAccount,
      roomPresent: true,
      roomRemovedAfterLock: false,
      configEnabled: true,
      tier: tier30,
      text: 'a'.repeat(tier30.maxLength + 1),
      balanceCny: 280,
    }).ok,
    false,
  )
  assert.equal(
    validateSuperChatDraft({
      account: signedInAccount,
      roomPresent: true,
      roomRemovedAfterLock: false,
      configEnabled: true,
      tier: tier30,
      text: '晚上好！\n新歌好听',
      balanceCny: 20,
    }).ok,
    false,
  )
  assert.equal(
    validateSuperChatDraft({
      account: signedInAccount,
      roomPresent: true,
      roomRemovedAfterLock: false,
      configEnabled: true,
      tier: tier30,
      text: '晚上好！\n新歌好听',
      balanceCny: 280,
    }).ok,
    true,
  )

  const snap = {
    accountUid: '42001',
    roomId: '24101',
    tierId: tier30.id,
    amount: tier30.amount,
    text: '晚上好！',
    quoteVersion: tier30.quoteVersion,
  }
  assert.match(
    detectSuperChatConfirmationStale(snap, {
      accountUid: '42001',
      roomId: '24104',
      roomPresent: true,
      tier: tier30,
      text: '晚上好！',
    }) ?? '',
    /目标直播间已变更/,
  )
  assert.match(
    detectSuperChatConfirmationStale(snap, {
      accountUid: '42001',
      roomId: '24101',
      roomPresent: true,
      tier: { ...tier30, quoteVersion: 'v2' },
      text: '晚上好！',
    }) ?? '',
    /报价或限制已更新/,
  )
})

test('SC receipts distinguish post-display audit, pending delivery and uncertain payment without parsing translated labels', () => {
  const stages = buildSuperChatStages('auditing', '¥100')
  const order = { status: 'auditing', stages } as const
  stages.audit.label = '待核验'
  assert.equal(superChatReceiptTitle(order), '已扣费，等待平台结果')
  stages.audit.label = '先展示后审核'
  stages.display.state = 'active'
  assert.equal(superChatReceiptTitle(order), '展示中，审核未定')
  stages.display.state = 'done'
  assert.equal(superChatReceiptTitle(order), '展示结束，审核未定')
  stages.display.state = 'pending'
  stages.audit.state = 'done'
  assert.equal(superChatReceiptTitle(order), '已通过，展示待确认')
  assert.equal(superChatReceiptTitle({ status: 'uncertain', stages }), '订单结果待核对')
  assert.equal(superChatReceiptTitle({ status: 'uncertain', stages: buildSuperChatStages('uncertain', '¥100') }), '扣费结果待核对')
})

test('buildSuperChatStages separates submit, charge, audit and display across lifecycle outcomes', () => {
  const auditing = buildSuperChatStages('auditing', '¥50')
  assert.equal(auditing.submit.state, 'done')
  assert.equal(auditing.charge.state, 'done')
  assert.equal(auditing.audit.state, 'warn')
  assert.equal(auditing.display.state, 'pending')

  const rejected = buildSuperChatStages('rejected', '¥50')
  assert.equal(rejected.audit.state, 'error')
  assert.match(rejected.charge.label, /官方账单/)

  const uncertain = buildSuperChatStages('uncertain', '¥50')
  assert.equal(uncertain.charge.state, 'error')
  assert.equal(uncertain.display.state, 'pending')
})

test('demo commerce submissions are idempotent by clientRequestId and support SC order status query', async () => {
  const session = openCommerceSession()
  const uid = `unit-idem-${Date.now()}`
  const giftCtx = buildDemoGiftContext('24101', uid)
  const flower = giftCtx.items.find(i => i.id === 'flower')!
  const giftReqId = createClientRequestId('gift')

  const r1 = await submitGiftOrder({
    clientRequestId: giftReqId,
    roomId: '24101',
    accountUid: uid,
    giftId: flower.id,
    quantity: 5,
    expectedUnitPrice: flower.unitPrice,
    quoteVersion: flower.quoteVersion,
  }, { roomName: '星野澪', gift: flower }, session)
  const r2 = await submitGiftOrder({
    clientRequestId: giftReqId,
    roomId: '24101',
    accountUid: uid,
    giftId: flower.id,
    quantity: 5,
    expectedUnitPrice: flower.unitPrice,
    quoteVersion: flower.quoteVersion,
  }, { roomName: '星野澪', gift: flower }, session)
  assert.ok('orderId' in r1 && 'orderId' in r2)
  assert.equal(r1.orderId, r2.orderId)
  assert.equal(r2.remainingBalance, 2795)
  assert.equal(await queryGiftOrderStatus(r1.orderId, '24104', uid, session), null)
  assert.equal(await queryGiftOrderStatus(r1.orderId, '24101', 'other', session), null)

  const scCfg = buildDemoSuperChatConfig('24101', uid)
  const tier50 = scCfg.tiers[1]
  const scReqId = createClientRequestId('sc')
  const sc1 = await submitSuperChatOrder({
    clientRequestId: scReqId,
    roomId: '24101',
    accountUid: uid,
    tierId: tier50.id,
    amount: tier50.amount,
    text: '第一行\n第二行',
    quoteVersion: tier50.quoteVersion,
  }, { roomName: '星野澪', tier: tier50 }, session)
  assert.ok('orderId' in sc1)
  assert.equal(sc1.status, 'auditing')
  assert.equal(await querySuperChatOrderStatus(sc1.orderId, '24104', uid, session), null)
  assert.equal(await querySuperChatOrderStatus(sc1.orderId, '24101', 'other', session), null)
  assert.equal(sc1.stages.charge.label, '模拟 ¥50')
  const queried = await querySuperChatOrderStatus(sc1.orderId, '24101', uid, session)
  assert.equal(queried?.status, 'displaying')
})

function giftReceipt(): GiftOrderReceipt {
  return {
    orderId: 'request', clientRequestId: 'request', accountUid: 'uid', roomId: '101', roomName: 'A',
    giftId: 'flower', giftName: '花', quantity: 1, actualCost: 1, unitLabel: '电池', isBag: false,
    status: 'uncertain', message: '待核对', updatedAt: Date.now(),
  }
}

test('in-flight orders survive panel disposal, block another ID, and notify a reopened panel', async () => {
  const orders = new CommerceOrders<GiftOrderReceipt>('gift')
  const original = giftReceipt()
  let resolve!: (value: GiftOrderReceipt) => void
  const deferred = new Promise<GiftOrderReceipt>(done => { resolve = done })
  const events: string[] = []
  const close = orders.watch('demo', 'uid', '101', () => {})
  const first = orders.run('demo', 'submit', original, () => deferred)
  close?.()
  orders.watch('demo', 'uid', '101', (receipt, busy) => events.push(`${receipt?.status}:${busy}`))
  let repeated = false
  await orders.run('demo', 'submit', { ...original, clientRequestId: 'new' }, async () => {
    repeated = true
    return original
  })
  assert.equal(repeated, false)
  orders.watch('demo', 'uid', '102', (r, busy) => assert.deepEqual([r, busy], [null, false]))
  orders.watch('demo', 'another', '101', (r, busy) => assert.deepEqual([r, busy], [null, false]))
  resolve({ ...original, orderId: 'resolved', status: 'confirmed' })
  await first
  assert.deepEqual(events, ['uncertain:true', 'confirmed:false'])
})

function installJournal(t: TestContext) {
  const storage = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  return storage
}

test('only bridge orders are journalled before dispatch and can be recovered in a fresh session', async t => {
  const storage = installJournal(t)
  const orders = new CommerceOrders<GiftOrderReceipt>('gift')
  const original = giftReceipt()
  let journalled = false
  await orders.run('bridge', 'submit', original, async () => {
    journalled = storage.size === 1
    throw new Error('timeout')
  })
  assert.equal(journalled, true)
  const reloaded = new CommerceOrders<GiftOrderReceipt>('gift')
  const seen: string[] = []
  reloaded.watch('bridge', 'uid', '101', receipt => seen.push(receipt!.status))
  reloaded.watch('demo', 'uid', '101', receipt => assert.equal(receipt, null))
  const demo = new CommerceOrders<SuperChatOrderReceipt>('superchat')
  const sc: SuperChatOrderReceipt = {
    orderId: 'request', clientRequestId: 'request', accountUid: 'uid', roomId: '101', roomName: 'A',
    amount: 30, currencySymbol: '¥', durationLabel: '60s', text: '你好', status: 'auditing',
    message: '模拟', stages: buildSuperChatStages('auditing', '¥30'), updatedAt: Date.now(),
  }
  await demo.run('demo', 'submit', sc, async () => sc)
  demo.watch('demo', 'uid', '101', receipt => assert.equal(receipt?.status, 'auditing'))
  demo.watch('bridge', 'uid', '101', receipt => assert.equal(receipt, null))
  const fresh = new CommerceOrders<SuperChatOrderReceipt>('superchat')
  fresh.watch('demo', 'uid', '101', receipt => assert.equal(receipt, null))
  assert.equal(storage.size, 1)
  await reloaded.run('bridge', 'query', original, async () => ({ ...original, orderId: 'done', status: 'confirmed' }))
  assert.deepEqual(seen, ['uncertain', 'uncertain', 'confirmed'])
  assert.equal(storage.size, 0)
})

test('mismatched receipts, failed lookups and wrong order IDs cannot unlock pending orders', async () => {
  const orders = new CommerceOrders<GiftOrderReceipt>('gift')
  const original = { ...giftReceipt(), orderId: 'server-1' }
  await orders.run('demo', 'submit', original, async () => original)
  const events: string[] = []
  orders.watch('demo', 'uid', '101', value => events.push(value!.status))
  for (const mismatch of [{ roomId: 'bad' }, { accountUid: 'bad' }, { clientRequestId: 'bad' }, { orderId: 'bad' }, { actualCost: 10 }]) {
    await orders.run('demo', 'query', original, async () => ({ ...original, ...mismatch, status: 'confirmed' }))
  }
  await orders.run('demo', 'query', original, async () => null)
  await orders.run('demo', 'query', original, async () => { throw new Error('offline') })
  assert.equal(events.length, 15)
  assert.ok(events.every(value => value === 'uncertain'))
})

test('a lost bridge cannot silently create a demo order', async () => {
  const session = { mode: 'bridge' as const, bridge: {} as DesktopCommerceBridge }
  const ctx = buildDemoGiftContext('101', 'changed')
  const gift = ctx.items.find(item => item.id === 'flower')!
  await assert.rejects(submitGiftOrder({
    clientRequestId: 'req', roomId: '101', accountUid: 'changed', giftId: gift.id, quantity: 1,
    expectedUnitPrice: gift.unitPrice, quoteVersion: gift.quoteVersion,
  }, { roomName: 'A', gift }, session), /连接已变化/)
  assert.equal(buildDemoGiftContext('101', 'changed').balance, ctx.balance)
})

test('invalid money, missing bag batch, expired stock and unknown balances fail closed', () => {
  const ctx = buildDemoGiftContext('101', 'validation')
  const gift = ctx.items.find(item => item.id === 'flower')!
  const bag = ctx.items.find(item => item.category === 'bag')!
  const common = { account: signedInAccount, roomPresent: true, roomRemovedAfterLock: false }
  const params = { ...common, gift, quantity: 1, balance: 100, balanceUnit: '电池' }
  for (const item of [{ ...gift, unitPrice: NaN }, { ...gift, unitPrice: -1 }, { ...gift, unitLabel: '元' },
    { ...bag, bagBatchId: undefined }, { ...bag, bagExpiresAt: 1 }]) {
    assert.equal(validateGiftSelection({ ...params, gift: item }).ok, false)
  }
  assert.equal(validateGiftSelection({ ...params, balance: null }).ok, false)
  const tier = buildDemoSuperChatConfig('101', 'validation').tiers[0]
  const sc = { ...common, tier, text: '你好', configEnabled: true, balanceCny: 100 }
  for (const amount of [NaN, Infinity, 0, -100]) {
    assert.equal(validateSuperChatDraft({ ...sc, tier: { ...tier, amount } }).ok, false)
  }
  assert.equal(validateSuperChatDraft({ ...sc, balanceCny: null }).ok, false)
})

test('desktop account must be authorized, present and not in a purge transition', () => {
  const ready = {
    phase: 'ready' as const, account: { uid: '42001', name: '小林' }, authorized: true,
    sendAuthorized: false, updatedAt: null, error: null, purgePending: false,
  }
  assert.equal(resolveCommerceAccount(true, ready).signedIn, true)
  for (const patch of [{ authorized: false }, { purgePending: true }, { account: null },
    { account: { uid: '', name: '小林' } }, { phase: 'expired' as const }]) {
    assert.equal(resolveCommerceAccount(true, { ...ready, ...patch }).signedIn, false)
  }
})

test('querying an older simulated SC does not restore a stale balance from a different room', async () => {
  const session = openCommerceSession()
  const accountUid = 'shared-preview'
  async function send(roomId: string) {
    const tier = buildDemoSuperChatConfig(roomId, accountUid).tiers[2]
    const receipt = await submitSuperChatOrder({
      roomId, accountUid, clientRequestId: createClientRequestId('sc'),
      tierId: tier.id, amount: tier.amount, quoteVersion: tier.quoteVersion, text: '你好',
    }, { roomName: roomId, tier }, session)
    assert.ok('orderId' in receipt)
    return receipt
  }
  const first = await send('A')
  assert.equal(first.remainingBalanceCny, 180)
  assert.equal((await send('B')).remainingBalanceCny, 80)
  assert.equal((await querySuperChatOrderStatus(first.orderId, 'A', accountUid, session))?.remainingBalanceCny, 80)
  await assert.rejects(send('A'), /余额不足/)
})

function pendingSc(): SuperChatOrderReceipt {
  return {
    orderId: 'sc-request', clientRequestId: 'sc-request', accountUid: 'uid', roomId: '101', roomName: 'A',
    amount: 30, currencySymbol: '¥', durationLabel: '60s', text: '晚安', status: 'uncertain',
    message: '待核对', stages: buildSuperChatStages('uncertain', '¥30'), updatedAt: Date.now(),
  }
}

test('an SC settled while closed is shown once on return to its account and room, never as a pending payment', async t => {
  const storage = installJournal(t)
  const orders = new CommerceOrders<SuperChatOrderReceipt>('superchat')
  const request = pendingSc()
  const response = deferred<SuperChatOrderReceipt>()
  const close = orders.watch('bridge', 'uid', '101', () => {})
  const send = orders.run('bridge', 'submit', request, () => response.promise)
  close?.()
  response.resolve({ ...request, orderId: 'SC-1', status: 'displaying', stages: buildSuperChatStages('displaying', '¥30') })
  await send
  assert.equal(storage.size, 0)
  orders.watch('bridge', 'uid', '102', value => assert.equal(value, null))
  orders.watch('bridge', 'other', '101', value => assert.equal(value, null))
  orders.watch('demo', 'uid', '101', value => assert.equal(value, null))
  const seen: string[] = []
  const leave = orders.watch('bridge', 'uid', '101', (value, busy) => seen.push(`${value?.orderId}:${busy}`))
  leave?.()
  assert.deepEqual(seen, ['SC-1:false'])
  orders.watch('bridge', 'uid', '101', value => assert.equal(value, null))
})

test('only nonempty preflight failures bound to the original submission can clear a pending payment', async t => {
  const storage = installJournal(t)
  const original = pendingSc()
  const cancelled = {
    accountUid: original.accountUid, roomId: original.roomId, clientRequestId: original.clientRequestId,
    notSubmitted: '用户取消',
  }
  for (const patch of [
    { accountUid: 'other' }, { roomId: '100' }, { clientRequestId: 'other' }, { notSubmitted: '' }, { status: 'uncertain' },
  ]) {
    storage.clear()
    const orders = new CommerceOrders<SuperChatOrderReceipt>('superchat')
    await orders.run('bridge', 'submit', original, async () => ({ ...cancelled, ...patch }))
    assert.equal(storage.size, 1)
    await orders.run('bridge', 'query', original, async () => cancelled)
    assert.equal(storage.size, 1)
  }
  storage.clear()
  const orders = new CommerceOrders<SuperChatOrderReceipt>('superchat')
  const settled: SuperChatOrderReceipt[] = []
  orders.watch('bridge', 'uid', '101', (value, busy) => {
    if (value && !busy) settled.push(value)
  })
  await orders.run('bridge', 'submit', original, async () => cancelled)
  assert.equal(storage.size, 0)
  assert.equal(settled[0].status, 'rejected')
  assert.equal(settled[0].stages.submit.label, '未提交')
  assert.equal(settled[0].stages.charge.label, '未扣费')
})

test('only a well-formed pending receipt of the correct kind can restore the native journal', async t => {
  const storage = installJournal(t)
  const orders = new CommerceOrders<GiftOrderReceipt>('gift')
  const original = giftReceipt()
  for (const invalid of [
    pendingSc(), { ...original, clientRequestId: '' }, { ...original, orderId: '' },
    { ...original, status: 'confirmed' }, { ...original, actualCost: NaN }, { ...original, quantity: 0 },
  ]) {
    assert.throws(() => orders.restore('bridge', invalid as GiftOrderReceipt), /记录异常/)
  }
  assert.equal(storage.size, 0)
  orders.restore('bridge', original)
  orders.restore('bridge', { ...original, clientRequestId: 'older' })
  assert.equal(storage.size, 1)
  const reloaded = new CommerceOrders<GiftOrderReceipt>('gift')
  reloaded.watch('bridge', 'uid', '101', value => assert.deepEqual(value, original))
  const key = [...storage.keys()][0]
  storage.set(key, JSON.stringify({ ...original, roomId: '202' }))
  const dispatch = t.mock.fn(async () => original)
  await assert.rejects(reloaded.run('bridge', 'submit', original, dispatch), /已阻止提交/)
  assert.equal(dispatch.mock.callCount(), 0)
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

test('a late submission during verification settles only its still-unknown order', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const storage = installJournal(t)
  const original = giftReceipt()
  const paid = { ...original, orderId: 'G-9', status: 'confirmed' as const }
  const cancelled = { clientRequestId: 'request', accountUid: 'uid', roomId: '101', notSubmitted: '用户取消' }
  for (const [late, query, expected] of [
    [paid, null, 'confirmed'], [cancelled, null, 'rejected'], [cancelled, paid, 'confirmed'],
  ] as const) {
    const orders = new CommerceOrders<GiftOrderReceipt>('gift')
    const settled: string[] = []
    orders.watch('bridge', 'uid', '101', (value, busy) => {
      if (value && !busy) settled.push(value.status)
    })
    const response = deferred<GiftOrderReceipt | typeof cancelled>()
    const submit = orders.run('bridge', 'submit', original, () => response.promise)
    t.mock.timers.tick(20_000)
    await submit
    assert.equal(storage.size, 1)
    const lookup = deferred<GiftOrderReceipt | null>()
    const check = orders.run('bridge', 'query', original, () => lookup.promise)
    response.resolve(late)
    await new Promise<void>(resolve => setImmediate(resolve))
    lookup.resolve(query)
    await check
    assert.deepEqual(settled, ['uncertain', expected])
    assert.equal(storage.size, 0)
  }
})

test('checking an older SC display can advance its status but never delete a newer pending request in another window', async t => {
  const storage = installJournal(t)
  const a = new CommerceOrders<SuperChatOrderReceipt>('superchat')
  const b = new CommerceOrders<SuperChatOrderReceipt>('superchat')
  const original = pendingSc()
  const showing: SuperChatOrderReceipt = {
    ...original, status: 'displaying', clientRequestId: 'old-request', orderId: 'SC-1', stages: buildSuperChatStages('displaying', '¥30'),
  }
  const ended: SuperChatOrderReceipt = {
    ...showing, status: 'display_ended', stages: buildSuperChatStages('display_ended', '¥30'),
  }
  const seen: string[] = []
  a.watch('bridge', 'uid', '101', (value, busy) => {
    if (value && !busy) seen.push(value.status)
  })
  await a.run('bridge', 'query', showing, async () => ended)
  assert.deepEqual(seen, ['display_ended'])
  assert.equal(storage.size, 0)
  const lookup = deferred<SuperChatOrderReceipt>()
  const check = a.run('bridge', 'query', ended, () => lookup.promise)
  await b.run('bridge', 'submit', original, async () => null)
  assert.equal(storage.size, 1)
  lookup.resolve({ ...ended, status: 'recalled', stages: buildSuperChatStages('recalled', '¥30') })
  await check
  assert.equal(storage.size, 1)
  assert.deepEqual(JSON.parse([...storage.values()][0]), original)
  assert.deepEqual(seen, ['display_ended', 'uncertain'])
})

test('a different batch, gift or recipient cannot unlock a pending gift receipt', async () => {
  const original: GiftOrderReceipt = {
    ...giftReceipt(), category: 'bag', bagBatchId: '98', platformGiftId: '1002', canonicalRoomId: '1101',
    anchorUid: '7708', isBag: true, unitLabel: '背包', actualCost: 0,
  }
  const orders = new CommerceOrders<GiftOrderReceipt>('gift')
  let status = ''
  orders.watch('demo', original.accountUid, original.roomId, value => { status = value?.status ?? '' })
  await orders.run('demo', 'submit', original, async () => null)
  const confirmed = { ...original, status: 'confirmed' as const }
  for (const change of [
    { bagBatchId: '99' }, { platformGiftId: '1001' }, { anchorUid: '7709' },
    { canonicalRoomId: '1102' }, { category: 'catalog' as const }, { bagBatchId: undefined },
  ]) {
    await orders.run('demo', 'query', original, async () => ({ ...confirmed, ...change }))
    assert.equal(status, 'uncertain')
  }
  await orders.run('demo', 'query', original, async () => confirmed)
  assert.equal(status, 'confirmed')
})

test('#183 legacy delivery is queryable without blocking a fresh order, unknown and undelivered orders remain locked', async t => {
  const storage = installJournal(t)
  const original = pendingSc()
  const paid: SuperChatOrderReceipt = {
    ...original, orderId: 'SC-42', messageId: '92', status: 'auditing', stages: buildSuperChatStages('auditing', '¥30'),
  }
  const key = 'openvup-dd:commerce-pending:v2:' + JSON.stringify(['bridge', 'superchat', 'uid', '101'])
  for (const state of ['active', 'done'] as const) {
    storage.clear()
    const shown = structuredClone(paid)
    shown.stages.display.state = state
    storage.set(key, JSON.stringify(shown))
    const orders = new CommerceOrders<SuperChatOrderReceipt>('superchat')
    orders.restore('bridge', shown)
    const results: string[] = []
    orders.watch('bridge', 'uid', '101', (r, busy) => { if (!busy) results.push(r?.status ?? 'empty') })
    await orders.run('bridge', 'query', shown, async () => ({ ...shown, messageId: '93', status: 'recalled' }))
    assert.deepEqual(results, ['empty', 'auditing'])
    let posts = 0
    await orders.run('bridge', 'submit', original, async () => { posts++; return null })
    await orders.run('bridge', 'submit', original, async () => { posts++; return null })
    assert.equal(posts, 1)
    assert.deepEqual(JSON.parse(storage.get(key)!), original)
  }
  for (const unsafe of [paid, { ...paid, orderId: paid.clientRequestId }, { ...paid, status: 'uncertain' as const }]) {
    const entry = structuredClone(unsafe)
    if (unsafe !== paid) entry.stages.display.state = 'done'
    storage.set(key, JSON.stringify(entry))
    let called = false
    await new CommerceOrders<SuperChatOrderReceipt>('superchat').run('bridge', 'submit', original, async () => {
      called = true
      return null
    })
    assert.equal(called, false)
  }
})
