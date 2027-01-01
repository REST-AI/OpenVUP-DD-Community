(() => {
  if (window !== window.top || location.origin !== 'http://127.0.0.1:5341'
      || !['/', '/index.html'].includes(location.pathname)) return;
  const invoke = (name, args) => window.__TAURI_INTERNALS__.invoke(name, args);
  if (!location.username && !location.password && !location.search && !location.hash) {
    Object.defineProperty(window, 'openvupDDUpdate', {value: Object.freeze({
      snapshot: () => invoke('dd_update_snapshot'),
      respond: (id, action) => invoke('dd_update_respond', {id, action}),
    })});
  }
  Object.defineProperty(window, 'openvupDDClips', {value: (operation, jobId, index) =>
    invoke('dd_clip_library', {operation, jobId, index})});
  // Capture before the component can swap the send button for an armed one.
  // Consume the activation synchronously, once, while the click is dispatching.
  const controls = Object.freeze(/*DD_CONTROLS*/{});
  let activation;
  window.addEventListener?.('click', event => {
    activation = undefined;
    if (!event.isTrusted || event.detail > 1) return;
    const button = event.target.closest?.('button[data-testid]');
    const id = button?.dataset.testid;
    if (!button?.disabled && Object.hasOwn(controls, id)) activation = { event, id };
  }, true);
  const commerceRequest = async (operation, payload) => {
    try {
      if (operation === 'sendGift' || operation === 'sendSuperChat') {
        const click = activation;
        activation = undefined;
        if (!click?.event.eventPhase || !document.hasFocus()) {
          const {clientRequestId, roomId, accountUid} = payload;
          return {clientRequestId, roomId, accountUid, notSubmitted: '请从当前窗口重新核对。'};
        }
        return await invoke('dd_commerce', {operation, payload, control: controls[click.id]});
      }
      return await invoke('dd_commerce', {operation, payload});
    } catch (error) {
      throw new Error(typeof error === 'string' ? error : '桌面消费连接中断，请核对原始记录。');
    }
  };
  const commerce = !location.username && !location.password && !location.search && !location.hash
    ? Object.freeze({
      getGiftContext: (roomId, accountUid) => commerceRequest('gifts', {roomId, accountUid}),
      getSuperChatConfig: (roomId, accountUid) => commerceRequest('tiers', {roomId, accountUid}),
      reviewGift: payload => commerceRequest('reviewGift', {
        ...payload, reviewTheme: document.documentElement.dataset.theme,
      }),
      cancelGiftReview: clientRequestId => commerceRequest('cancelGiftReview', {clientRequestId}),
      sendGift: payload => commerceRequest('sendGift', payload),
      reviewSuperChat: payload => commerceRequest('reviewSuperChat', {
        ...payload, reviewTheme: document.documentElement.dataset.theme,
      }),
      cancelSuperChatReview: clientRequestId => commerceRequest('cancelSuperChatReview', {clientRequestId}),
      sendSuperChat: payload => commerceRequest('sendSuperChat', payload),
      queryGiftOrder: (orderId, roomId, accountUid) => commerceRequest('giftReceipt', {orderId, roomId, accountUid}),
      querySuperChatOrder: (orderId, roomId, accountUid) => commerceRequest('scReceipt', {orderId, roomId, accountUid}),
      openOfficialOrders: () => commerceRequest('help', {}),
    }) : undefined;
  const action = operation => invoke('dd_account_action', {operation});
  Object.defineProperty(window, 'openvupDDDesktopAccount', {value: Object.freeze({
    commerce,
    openDanmaku: ticket => invoke('dd_open_danmaku', {ticket}),
    status: () => invoke('dd_account_status'),
    listAccounts: () => invoke('dd_account_list'),
    selectAccount: uid => invoke('dd_account_select', {uid}),
    addAccount: () => invoke('dd_account_add'),
    followings: () => invoke('dd_account_followings'),
    authorize: () => action('authorize'),
    refresh: () => action('refresh'),
    refreshIfStale: () => action('refresh-if-stale'),
    forget: () => action('forget'),
    setSendAuthorization: enabled => invoke('dd_account_send_authorization', {enabled}),
    sendDanmaku: payload => invoke('dd_account_send', {payload}),
    emotes: roomId => invoke('dd_account_emotes', {roomId}),
    danmakuTextLimit: roomId => invoke('dd_account_danmaku_text_limit', {roomId}),
    playback: (roomId, allQualities = false) => invoke('dd_account_playback', {roomId, allQualities}),
  })});
})();
