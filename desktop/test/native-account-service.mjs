import { createServer } from 'node:http'
import { appendFile } from 'node:fs/promises'

// Copied into the generated fixture bundle only. Every endpoint is fictional.
const workbenchPort = 5347
const providerPort = 5348
await appendFile(process.env.OPENVUP_DD_FIXTURE_SERVICE_LOG, process.pid + '\n', {mode:0o600})
const commands = []
const posts = []
const csrf = 'd7'.repeat(16)
let dialog = 0
let approval = null
let secondExpired = false
let approvedAt = null
let scope = null
let report = null
let navigationReads = 0
let wrongUid = false
let transient = 0
let dropSession = 0
let followingsUnavailable = false
const followingRequests = []
let liveListReads = 0
let followingGate
let releaseFollowings
let laterFollowingGate
let releaseLaterFollowings

const workbenchPage = `<!doctype html><meta charset="utf-8"><title>DD Native Account Test</title>
<h1>DD Native Account Test</h1><script>
const api = window.openvupDDDesktopAccount;
const native = operation => window.__TAURI_INTERNALS__.invoke('dd_fixture_control', {operation});
const report = value => fetch('/__report', {method:'POST', body:JSON.stringify(value)});
let running = false;
let media = null;
let ticket = null;
let delivery = null;
let picker = null;
let cleanup = null;
async function step() {
  if (running) return;
  running = true;
  try {
    const {operation} = await fetch('/__command').then(r => r.json());
    if (['close-login', 'close-main', 'minimize-main', 'minimize-login'].includes(operation)) await native(operation);
    else if (operation === 'missing-ticket') {
      void native(operation).then(value => { ticket = value; });
    }
    else if (operation === 'profile-cleanup') cleanup = await native(operation);
    else if (operation === 'add-account') {
      picker = {operation, pending:true};
      void api.addAccount().then(
        () => { picker = {operation, ok:true}; },
        error => { picker = {operation, error:String(error)}; },
      );
    } else if (operation === 'list-accounts') {
      picker = {operation, accounts:await api.listAccounts()};
    } else if (operation?.startsWith('select-')) {
      try {
        await api.selectAccount(operation.slice(7));
        picker = {operation, ok:true};
      } catch (error) {
        picker = {operation, error:String(error)};
      }
    } else if (operation === 'media') {
      const [emotes, playback, invalid] = await Promise.all([
        api.emotes('101'), api.playback('101', true), api.playback('bad', true),
      ]);
      const textLimit = await api.danmakuTextLimit('101');
      const noTextLimit = await api.danmakuTextLimit('102');
      media = {emotes, playback, invalid, textLimit, noTextLimit};
    } else if (operation === 'send-grant' || operation === 'send-revoke') {
      await api.setSendAuthorization(operation === 'send-grant');
    } else if (operation?.startsWith('send-')) {
      const draft = operation === 'send-emote'
        ? {roomId:'101', text:'[本房]', dmType:1, emoticonUnique:'room_101_1'}
        : {roomId:'101', text:operation === 'send-unknown' ? '模拟丢失回执' : '合成弹幕'};
      if (operation === 'send-wrong-account') draft.accountUid = '90099102';
      delivery = {label:operation, result:await api.sendDanmaku(draft)};
    } else if (operation) await api[operation]();
    await report({state:await api.status(), followings:await api.followings(), windows:await native('windows'), media, ticket, delivery, picker, cleanup,
      feedbackEnvironment:window.openvupDDFeedbackEnvironment, feedbackEnvironmentFrozen:Object.isFrozen(window.openvupDDFeedbackEnvironment)});
  } catch { void report({error:true}); }
  finally { running = false; }
}
setInterval(step, 180);
step();
</script>`

const loginPage = `<!doctype html><meta charset="utf-8"><title>Fictional login provider</title>
<h1>Fictional login provider</h1><script>
(async () => {
  let scope = 'denied';
  for (const command of ['dd_account_status', 'dd_account_list', 'dd_account_select', 'dd_account_danmaku_text_limit']) {
    try { await window.__TAURI_INTERNALS__.invoke(command, {uid:'90099101', roomId:'101'}); scope = 'allowed'; } catch {}
  }
  await fetch('/__login-scope', {method:'POST', body:scope});
})();
const timer = setInterval(async () => {
  if (!(await fetch('/__approval').then(r => r.json()))) return;
  clearInterval(timer);
  await fetch('/__approve', {method:'POST'});
}, 180);
</script>`

const json = (res, value) => res.writeHead(200, {
  'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8',
}).end(JSON.stringify(value))
const html = (res, page) => res.writeHead(200, {
  'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8',
}).end(page)
const missing = res => res.writeHead(404).end()
async function body(req) {
  let value = ''
  for await (const chunk of req) {
    value += chunk
    if (value.length > 65_536) throw Error('Fixture body exceeded its limit')
  }
  return value
}

const workbench = createServer(async (req, res) => {
  if (req.method === 'GET') {
    if (req.url === '/') return html(res, workbenchPage)
    if (req.url === '/__command') return json(res, {operation:commands.shift() ?? null})
    if (req.url === '/__state') return json(res, {dialog, scope, report, approvedAt, navigationReads, posts, followingRequests, liveListReads})
  }
  if (req.method === 'POST') {
    if (req.url === '/__report') report = JSON.parse(await body(req))
    else if (req.url === '/__drive') {
      const operation = await body(req)
      if (operation === 'approve') approval = '90099101'
      else if (operation === 'approve-second') approval = '90099102'
      else if (operation === 'drop-session') dropSession = 2
      else if (operation === 'wrong-uid-once') wrongUid = true
      else if (operation === 'transient-nav') transient = 2
      else if (operation === 'expire-second') secondExpired = true
      else if (operation === 'restore-second') secondExpired = false
      else if (operation === 'limit-followings') followingsUnavailable = true
      else if (operation === 'restore-followings') followingsUnavailable = false
      else if (operation === 'hold-later-followings') {
        laterFollowingGate = new Promise(resolve => { releaseLaterFollowings = resolve })
      } else if (operation === 'release-later-followings') {
        releaseLaterFollowings?.()
        laterFollowingGate = undefined
      }
      else if (operation === 'hold-followings') {
        followingGate = new Promise(resolve => { releaseFollowings = resolve })
      } else if (operation === 'release-followings') {
        releaseFollowings?.()
        followingGate = undefined
      }
      else commands.push(operation)
    } else return missing(res)
    return res.writeHead(204).end()
  }
  return missing(res)
})

const provider = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${providerPort}`)
  if (req.method === 'GET' && url.pathname === '/login') {
    dialog++
    scope = null
    return html(res, loginPage)
  }
  if (req.method === 'POST' && url.pathname === '/__login-scope') {
    scope = await body(req)
    return res.writeHead(204).end()
  }
  if (req.method === 'GET' && url.pathname === '/__approval') return json(res, approval)
  if (req.method === 'POST' && url.pathname === '/__approve' && approval) {
    const uid = approval
    approval = null
    approvedAt = Date.now()
    return res.writeHead(204, {
      'Set-Cookie': [
        'dd_fixture=accepted', 'DedeUserID=' + uid, 'SESSDATA=fixture-session', 'bili_jct=' + csrf,
      ].map(cookie => cookie + '; HttpOnly; Max-Age=3600; SameSite=Lax; Path=/'),
    }).end()
  }
  if (url.pathname === '/x/web-interface/nav') navigationReads++
  const result = (code, data) => json(res, {code,data})
  if (!req.headers.cookie?.split('; ').includes('dd_fixture=accepted')) return result(-101, {isLogin:false})
  const second = req.headers.cookie.split('; ').includes('DedeUserID=90099102')
  if (second && secondExpired) return result(-101, {isLogin:false})
  if (req.method === 'POST' && url.pathname === '/msg/send') {
    const form = new URLSearchParams(await body(req))
    const hasCsrf = form.get('csrf') === csrf && form.get('csrf_token') === csrf
    const hasSession = req.headers.cookie?.includes('SESSDATA=fixture-session')
    posts.push({room:form.get('roomid'), message:form.get('msg'), type:form.get('dm_type'), csrf:hasCsrf && hasSession})
    if (!hasCsrf || !hasSession) return result(-111, null)
    if (form.get('msg') === '模拟丢失回执') return req.socket.destroy()
    return result(0, {mode_info:{extra:JSON.stringify({id_str:'9007199254740996'})}})
  }
  if (url.pathname === '/x/web-interface/nav') {
    if (wrongUid) {
      wrongUid = false
      return result(0, {isLogin:true, mid:90099103, uname:'错误身份样本'})
    }
    if (dropSession > 0 && --dropSession === 0) {
      res.setHeader('Set-Cookie','SESSDATA=; HttpOnly; Max-Age=0; SameSite=Lax; Path=/')
    } else if (transient > 0) {
      transient--
      return result(transient ? 0 : -101, {isLogin:false})
    } else if (!req.headers.cookie.includes('SESSDATA=fixture-session')) {
      res.setHeader('Set-Cookie','SESSDATA=fixture-session; HttpOnly; Max-Age=3600; SameSite=Lax; Path=/')
    }
    return result(0, {
      isLogin:true, mid:second ? 90099102 : 90099101, uname:second ? '第二个虚构账号' : '虚构账号',
      face:second ? 'https://example.invalid/bfs/face/non-bilibili.png' : '//i0.hdslb.com/bfs/face/fixture.png?discard=1',
      extra:'excluded',
    })
  }
  if (url.pathname === '/xlive/web-ucenter/user/following') {
    const page = url.searchParams.get('page')
    const size = url.searchParams.get('page_size')
    followingRequests.push({page, size})
    if (followingsUnavailable) return result(-352, null)
    await followingGate
    const first = page === '1'
    if (!first) await laterFollowingGate
    const face = first ? '//i0.hdslb.com/bfs/face/test.png' : 'https://example.invalid/bfs/face/no.png'
    // Upstream has reported success with a truncated list for unsupported page sizes.
    const totalPage = size === '10' ? 2 : 1
    const roomId = (first ? 101 : 102) + (second ? 100 : 0)
    return result(0, {totalPage,list:[{roomid:roomId,uname:first?'直播样本':'下播样本',title:'虚构',live_status:first?1:0,face}]})
  }
  if (url.pathname === '/xlive/web-ucenter/v1/xfetter/GetWebList') {
    liveListReads++
    return result(0, {rooms:[{room_id:101,online:88}]})
  }
  if (url.pathname === '/xlive/web-room/v1/index/getInfoByUser') {
    const length = url.searchParams.get('room_id') === '101' ? 40 : undefined
    return result(0, {property:{danmu:{length}}, omitted:'not part of the bridge response'})
  }
  if (url.pathname === '/xlive/web-ucenter/v2/emoticon/GetEmoticons') {
    return result(0, {data:[{pkg_id:9,pkg_name:'虚构表情',emoticons:[
      {emoji:'本房',emoticon_unique:'room_101_1',perm:1,url:'//i0.hdslb.com/bfs/live/ok.png?discard=1'},
      {emoji:'别房',emoticon_unique:'room_102_1',perm:1,url:'//i0.hdslb.com/bfs/live/no.png'},
      {emoji:'错域',emoticon_unique:'room_101_2',perm:1,url:'https://elsewhere.invalid/bfs/live/no.png'},
    ]}]})
  }
  if (url.pathname === '/xlive/web-room/v2/index/getRoomPlayInfo') {
    const qn = Number(url.searchParams.get('qn'))
    const variant = (format, actual) => {
      const bareQuery = format === 'fmp4'
      return {format_name:format,codec:[{
        codec_name:'avc',base_url:`/fixture/${format}/${actual}.m3u8` + (bareQuery ? '?' : ''),
        current_qn:actual,accept_qn:[150,400,10000],
        url_info:['wrong.example', 'fixture.bilivideo.com'].map(host => ({
          host:'https://' + host, extra:(bareQuery ? '' : '?') + 'fixture=verified',
        })),
      }]}
    }
    const format = qn === 10000
      ? [variant('ts', 10000), variant('fmp4', 10000)]
      : qn === 400 ? [variant('fmp4', 150), variant('ts', 400)] : [variant('ts', 150)]
    return result(0, {room_id:101,live_status:1,playurl_info:{playurl:{
      qn_desc:[{qn:150,desc:'虚构基础'},{qn:400,desc:'虚构中档'},{qn:10000,desc:'虚构高档'}],
      stream:[{protocol_name:'http_hls',format}],
    }}})
  }
  return result(-404, null)
})
provider.listen(providerPort, '127.0.0.1', () => {
  workbench.listen(workbenchPort, '127.0.0.1', () => console.log(`OPENVUP_DD_READY http://127.0.0.1:${workbenchPort}`))
})
process.stdin.on('end', () => {
  for (const server of [provider, workbench]) {
    server.close()
    server.closeAllConnections()
  }
})
process.stdin.resume()
