(() => {
  if (window !== window.top || location.origin !== 'http://127.0.0.1:5341'
      || location.username || location.password || !['/', '/index.html'].includes(location.pathname)) return;
  Object.defineProperty(window, 'openvupDDWindow', {
    value: action => window.__TAURI_INTERNALS__.invoke('dd_window_action', { action }),
  });
})();
