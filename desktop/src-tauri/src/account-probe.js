(function project(expected, endpoint) {
  if (location.href !== expected) return null;
  const raw = document.querySelector('pre')?.textContent ?? document.body?.textContent;
  const invalid = detail => endpoint === 'nav' ? {code:null, detail} : null;
  if (!raw || raw.length > 2097152) return invalid(raw ? 'oversize' : 'empty');
  let envelope;
  try { envelope = JSON.parse(raw); } catch { return invalid('invalid-json'); }
  if (!Number.isSafeInteger(envelope?.code)) {
    if (endpoint !== 'nav') return null;
    const code = envelope?.code;
    const rawCode = typeof code === 'boolean' || typeof code === 'number'
      || (typeof code === 'string' && /^-?\d{1,16}$/.test(code)) ? code : null;
    return { code: null, rawCode, detail: code === undefined ? 'missing' : code === null ? 'null' : 'invalid-type' };
  }
  const data = envelope.data;
  const nav = endpoint === 'nav'
    ? { rawCode: envelope.code, isLogin: typeof data?.isLogin === 'boolean' ? data.isLogin : null }
    : {};
  if (envelope.code !== 0) return { code: envelope.code, ...nav };
  const decimal = (value, max) => {
    if (typeof value !== 'string' && !Number.isSafeInteger(value)) return null;
    const text = String(value);
    return text.length <= max && /^[1-9][0-9]*$/.test(text) ? text : null;
  };
  const string = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
  const roomStatus = value => value === 1 ? true : value === 0 || value === 2 ? false : null;
  const popularity = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const asset = value => {
    if (typeof value !== 'string' || value.length > 512) return null;
    try {
      const url = new URL(value.startsWith('//') ? 'https:' + value : value);
      if (!['http:', 'https:'].includes(url.protocol) || !/^(?:[a-z0-9-]+\.)+hdslb\.com$/.test(url.hostname)
          || url.username || url.password || url.port || !url.pathname.startsWith('/bfs/')) return null;
      url.protocol = 'https:';
      url.search = '';
      url.hash = '';
      return url.href;
    } catch { return null; }
  };
  switch (endpoint) {
    case 'nav': {
      if (nav.isLogin === false) return { code: -101, ...nav };
      if (nav.isLogin !== true) return { code: null, ...nav };
      const uid = decimal(data.mid, 20);
      const name = string(data.uname, 64);
      const avatar = asset(data.face);
      return uid && name ? { code: 0, ...nav, account: { uid, name, ...(avatar ? { avatar } : {}) } } : { code: null, ...nav, detail: 'invalid-identity' };
    }
    case 'following': {
      const pages = Number(data?.totalPage);
      if (!Number.isSafeInteger(pages) || pages < 0 || pages > 500 || (!Array.isArray(data?.list) && pages !== 0)) return null;
      const rows = (data.list || []).slice(0, 50).flatMap(row => {
        const id = decimal(row?.roomid, 12), name = string(row?.uname, 64);
        const ownerUid = decimal(row?.uid, 20);
        const avatar = asset(row?.face) ?? asset(row?.uface) ?? asset(row?.avatar);
        return id && name ? [{
          id, name, ...(ownerUid ? { ownerUid } : {}), title: string(row.title, 120), live: roomStatus(row.live_status), ...(avatar ? { avatar } : {}),
        }] : [];
      });
      return { code: 0, pages, rows };
    }
    case 'live': {
      if (!Array.isArray(data?.rooms)) return null;
      const rooms = data.rooms.slice(0, 5000).flatMap(room => {
        const id = decimal(room?.room_id, 12);
        return id ? [{ id, popularity: popularity(room.online) }] : [];
      });
      return { code: 0, rooms };
    }
    case 'playback': {
      const id = decimal(data?.room_id, 12);
      if (!id) return null;
      const live = roomStatus(data.live_status);
      const result = { code: 0, id, live, playable: live === true && !data.is_hidden && !data.is_locked && !data.encrypted };
      if (!result.playable) return result;
      const play = data.playurl_info?.playurl;
      const array = (value, limit) => Array.isArray(value) ? value.slice(0, limit) : [];
      const quality = value => Number.isInteger(value) && value > 0 && value <= 100000;
      const requestedQn = Number(new URL(expected).searchParams.get('qn'));
      let selectedFmp4 = false;
      for (const stream of array(play?.stream, 8)) {
        if (stream?.protocol_name !== 'http_hls') continue;
        for (const format of array(stream.format, 8)) {
          if (!['ts', 'fmp4'].includes(format?.format_name)) continue;
          const isFmp4 = format.format_name === 'fmp4';
          for (const codec of array(format.codec, 8)) {
            const base = codec?.base_url;
            if (codec?.codec_name !== 'avc' || typeof base !== 'string' || base.length > 2048
                || !base.startsWith('/') || base.startsWith('//') || base.includes('\\')) continue;
            const qn = quality(codec.current_qn) ? codec.current_qn : null;
            // Keep the verified QN before preferring fMP4 for the same quality.
            if (result.variant && (qn === result.variant.qn ? !isFmp4 || selectedFmp4 : qn !== requestedQn)) continue;
            for (const server of array(codec.url_info, 16)) {
              if (typeof server?.host !== 'string' || server.host.length > 255) continue;
              const extra = server.extra ?? '';
              if (typeof extra !== 'string' || extra.length > 4096) continue;
              // Bilibili can leave the query separator in base_url and return bare signed parameters in extra.
              const baseEndsWithQuerySeparator = base.includes('?') && /[?&]$/.test(base);
              if (extra && !/^[?&]/.test(extra)
                  && !(baseEndsWithQuerySeparator && /^[\w.%~-]+=/.test(extra))) continue;
              try {
                const host = new URL(server.host);
                if (host.protocol !== 'https:' || host.username || host.password || host.port ||
                    !/(^|\.)(bilivideo\.(cn|com)|hdslb\.com)$/.test(host.hostname)) continue;
                const playlist = new URL(base + extra, host);
                if (playlist.origin !== host.origin || !playlist.pathname.endsWith('.m3u8')) continue;
                playlist.hash = '';
                const description = array(play.g_qn_desc ?? play.qn_desc, 50).find(entry => entry?.qn === qn);
                result.variant = {
                  url: playlist.href, qn, label: string(description?.desc, 24) || ('QN ' + qn),
                  accepted: [...new Set(array(codec.accept_qn, 16).filter(quality))].slice(0, 8),
                };
                if (qn === requestedQn && isFmp4) return result;
                selectedFmp4 = isFmp4;
                break;
              } catch { /* Try the next advertised CDN. */ }
            }
          }
        }
      }
      return result;
    }
    case 'danmaku-text-limit': {
      const maxLength = data?.property?.danmu?.length;
      return Number.isSafeInteger(maxLength) && maxLength > 0 && maxLength <= 100
        ? { code: 0, maxLength }
        : null;
    }
    case 'emotes': {
      if (!Array.isArray(data?.data)) return null;
      const roomId = new URL(expected).searchParams.get('room_id');
      const packs = data.data.slice(0, 30).flatMap(pack => {
        const id = decimal(pack?.pkg_id, 16), name = string(pack?.pkg_name, 48);
        if (!id || !name || !Array.isArray(pack.emoticons)) return [];
        const emotes = pack.emoticons.slice(0, 100).flatMap(item => {
          const token = string(item?.emoji, 64), unique = item?.emoticon_unique, url = asset(item?.url);
          if (!token || !url || typeof unique !== 'string' || !/^[\w-]{1,128}$/.test(unique)) return [];
          const owner = /^room_(\d+)_/.exec(unique)?.[1];
          return owner && owner !== roomId ? [] : [{ token, unique, url, dmType: 1, unlocked: item.perm === 1 }];
        });
        if (!emotes.length) return [];
        const scope = emotes.some(item => item.unique.startsWith('room_')) ? 'room'
          : typeof pack.unlock_identity === 'number' && pack.unlock_identity > 0 ? 'upower' : 'general';
        return [{ id, name, scope, emotes }];
      });
      return { code: 0, catalog: { roomId, maxLength: 20, packs, source: 'desktop' } };
    }
    default:
      return null;
  }
})
