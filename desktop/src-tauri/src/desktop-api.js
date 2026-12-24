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
  const action = operation => invoke('dd_account_action', {operation});
  Object.defineProperty(window, 'openvupDDDesktopAccount', {value: Object.freeze({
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
