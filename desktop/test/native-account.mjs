import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Run from an interactive desktop. The executable can be a prepared payload
// Node or OPENVUP_DD_TEST_NODE pointing to the official standalone runtime.
// OPENVUP_DD_TEST_TARGET optionally selects an independent fixture build cache.
const mac = process.platform === 'darwin'
assert(mac || process.platform === 'win32', 'Run from a macOS or Windows desktop session')
const desktop = resolve(import.meta.dirname, '..')
const runtime = join(desktop, '..', '.runtime', 'dd-app', 'native-regression')
const home = 'http://127.0.0.1:5347'
const upstream = 'http://127.0.0.1:5348'
const program = 'openvup-dd-nativecheck'
const name = 'OpenVUP DD Native Fixture'
const nodeName = mac ? 'node' : 'node.exe'
const node = resolve(process.env.OPENVUP_DD_TEST_NODE ?? join(desktop, 'src-tauri', 'payload', nodeName))
const nodeCheck = spawnSync(node, ['--version'], {encoding:'utf8'})
assert.equal(nodeCheck.stdout?.trim(), 'v24.21.0',
  'Set OPENVUP_DD_TEST_NODE to the standalone Node 24.21.0 executable or prepare the desktop payload')
assert((await stat(node)).size > 10_000_000, 'The fixture requires the standalone Node executable')

async function portFree(port) {
  const listener = createServer()
  try {
    listener.listen(port, '127.0.0.1')
    await once(listener, 'listening')
    return true
  } catch {
    return false
  } finally {
    if (listener.listening) await new Promise(resolve => listener.close(resolve))
  }
}
async function free() {
  return (await Promise.all([portFree(5347), portFree(5348)])).every(Boolean)
}
assert(await free(), 'Fixture ports 5347/5348 must be available')

await mkdir(runtime, {recursive:true, mode:0o700})
const run = await mkdtemp(join(runtime, 'run-'))
const source = join(desktop, 'src-tauri')
const fixtureDesktop = join(run, 'desktop')
const crate = join(fixtureDesktop, 'src-tauri')
const target = resolve(process.env.OPENVUP_DD_TEST_TARGET ?? join(runtime, 'cargo-target'))
assert.notEqual(target, resolve(process.env.CARGO_TARGET_DIR ?? join(source, 'target')),
  'Use an independent target for the test fixture')
await mkdir(crate, {recursive:true, mode:0o700})
for (const entry of ['Cargo.toml', 'Cargo.lock', 'build.rs', 'capabilities', 'fallback', 'icons', 'src', 'tauri.macos.conf.json']) {
  await cp(join(source, entry), join(crate, entry), {recursive:true})
}
// build.rs embeds this allowlist at compile time on every host.
await mkdir(join(crate, 'nsis'))
await copyFile(join(source, 'nsis', 'assets.sha256'), join(crate, 'nsis', 'assets.sha256'))
// This synthetic account fixture must never check for or install a public DD build.
await writeFile(join(crate, 'updater.pub'), '')
for (const entry of ['Cargo.toml', 'src']) {
  await cp(join(desktop, '..', 'clipper', entry), join(run, 'clipper', entry), {recursive:true})
}
const fixtureWebServer = join(run, 'web', 'server')
await mkdir(fixtureWebServer, {recursive:true, mode:0o700})
await copyFile(join(desktop, '..', 'web', 'server', 'room-event-catalog.json'),
  join(fixtureWebServer, 'room-event-catalog.json'))
const edit = async (file, transform) => {
  const path = join(crate, file)
  const original = await readFile(path, 'utf8')
  const changed = transform(original)
  assert.notEqual(changed, original, 'Fixture substitution failed for ' + file)
  await writeFile(path, changed)
}
const replace = (text, needle, next) => {
  assert(text.includes(needle), 'Missing fixture source marker: ' + needle)
  return text.replace(needle, next)
}
const uuid = randomUUID().replaceAll('-', '')
const config = JSON.parse(await readFile(join(source, 'tauri.conf.json'), 'utf8'))
config.identifier = 'app.openvup.dd.nativecheck-' + uuid
config.productName = name
delete config.build.beforeBuildCommand
delete config.build.beforeDevCommand
await writeFile(join(crate, 'tauri.conf.json'), JSON.stringify(config))
for (const file of ['Cargo.toml', 'Cargo.lock']) {
  await edit(file, text => replace(text, 'name = "openvup-dd"', 'name = "' + program + '"'))
}
await edit('capabilities/desktop-workbench.json', text => {
  const capability = JSON.parse(text.replaceAll('5341', '5347'))
  capability.permissions.push('allow-dd-fixture-control')
  return JSON.stringify(capability)
})
await edit('build.rs', text => replace(text, '        "dd_account_playback",',
  '        "dd_account_playback",\n        "dd_fixture_control",'))
await edit('src/desktop-api.js', text => replace(text, '127.0.0.1:5341', '127.0.0.1:5347'))
await edit('src/window-api.js', text => replace(text, '127.0.0.1:5341', '127.0.0.1:5347'))
await edit('capabilities/desktop-window.json', text => replace(text, '127.0.0.1:5341', '127.0.0.1:5347'))
await edit('src/main.rs', text => {
  const control = `
#[tauri::command]
async fn dd_fixture_control(window: WebviewWindow, app: AppHandle, operation: String) -> Result<Value, String> {
    require_workbench(&window)?;
    let login = app.webview_windows().into_iter()
        .find_map(|(label, view)| label.starts_with("dd-bili-login-").then_some(view));
    let describe = |view: &WebviewWindow| serde_json::json!({
        "minimized": view.is_minimized().ok(),
        "focused": view.is_focused().ok(),
    });
    match operation.as_str() {
        "close-login" => {
            if let Some(login) = login {
                login.close().map_err(|e| e.to_string())?;
            }
        }
        "minimize-main" => window.minimize().map_err(|e| e.to_string())?,
        "minimize-login" => login.ok_or("No fictional login window")?
            .minimize().map_err(|e| e.to_string())?,
        "missing-ticket" => return tauri::async_runtime::spawn_blocking(move || {
            account::fixture_ticket(&app)
        }).await.map_err(|error| error.to_string()),
        "windows" => return Ok(serde_json::json!({
            "main": describe(&window),
            "probes": app.webview_windows().into_keys().filter(|label| label.starts_with("dd-bili-api-")).collect::<Vec<_>>(),
            "login": login.as_ref().map(describe),
        })),
        "profile-cleanup" => {
            let root = app.path().app_local_data_dir().map_err(|e| e.to_string())?
                .join("bilibili-account");
            let read = |filename| -> Result<Value, String> {
                let bytes = std::fs::read(root.join(filename)).map_err(|e| e.to_string())?;
                serde_json::from_slice(&bytes).map_err(|e| e.to_string())
            };
            return Ok(serde_json::json!({
                "legacyRetired": read("profiles.json")?["retired"]
                    .as_array().is_some_and(|ids| ids.iter().any(|id| id.as_u64() == Some(0))),
                "legacyAuthorized": read("consent.json")?["uid"].is_string(),
            }));
        }
        "close-main" => window.close().map_err(|e| e.to_string())?,
        _ => return Err("Unrecognized fixture operation".into()),
    }
    Ok(Value::Null)
}

`
  const configured = text.replaceAll('5341', '5347')
  return replace(replace(configured, 'fn main() {', control + 'fn main() {'),
    '            dd_account_send\n', '            dd_account_send,\n            dd_fixture_control\n')
})
await edit('src/account.rs', text => {
  const isolated = replace(replace(text, '"https://api.bilibili.com"', JSON.stringify(upstream)),
    '"https://api.live.bilibili.com"', JSON.stringify(upstream))
  return replace(isolated, 'const REFRESH_INTERVAL: Duration = Duration::from_secs(30);',
    'const REFRESH_INTERVAL: Duration = Duration::from_secs(1);') + `
pub fn fixture_ticket(app: &AppHandle) -> Value {
    let generation = state(app).lock().unwrap().generation;
    room_ticket(1, app, "101", generation, &std::sync::atomic::AtomicBool::new(false))
}
`
})
await edit('src/account_web.rs', text => {
  const bytes = uuid.match(/../g).map(byte => '0x' + byte).join(', ')
  const profile = text.match(/const PROFILE_ID: \[u8; 16\] = \[[\s\S]*?\];/)?.[0]
  const navigation = text.match(/fn official_login_url\(url: &Url\) -> bool \{[\s\S]*?\n\}/)?.[0]
  assert(profile && navigation, 'Missing fixture profile and navigation markers')
  const isolated = replace(text, 'https://passport.bilibili.com/login', upstream + '/login')
  return replace(replace(isolated, profile, 'const PROFILE_ID: [u8; 16] = [' + bytes + '];'),
    navigation, 'fn official_login_url(url: &Url) -> bool { url.as_str() == LOGIN_URL }')
})
await mkdir(join(crate, 'payload'), {mode:0o700})
await copyFile(node, join(crate, 'payload', nodeName))
if (mac) await chmod(join(crate, 'payload', nodeName), 0o755)
await copyFile(join(import.meta.dirname, 'native-account-service.mjs'), join(crate, 'payload', 'service.mjs'))

// An override would defeat testing the two separate, app-owned WebView2 locations.
const processEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^WEBVIEW2_(USER_DATA_FOLDER|ADDITIONAL_BROWSER_ARGUMENTS|WAIT_FOR_SCRIPT_DEBUGGER|PIPE_FOR_SCRIPT_DEBUGGER)$/i.test(key)))
const serviceLog = join(run, 'service-starts.txt')
processEnv.OPENVUP_DD_FIXTURE_SERVICE_LOG = serviceLog
delete processEnv.OPENVUP_DD_UPDATE_PUBKEY
if (!mac) {
  for (const hive of ['HKLM', 'HKCU']) for (const id of [config.identifier, program + '.exe']) {
    const key = hive + String.raw`\Software\Policies\Microsoft\Edge\WebView2\UserDataFolder`
    const policy = spawnSync('reg.exe', ['query', key, '/v', id], {stdio:'ignore', windowsHide:true})
    assert(!policy.error && policy.status !== 0, 'A WebView2 fixture data-folder policy prevents an isolated run')
  }
}
const build = spawnSync(process.execPath, [
  join(desktop, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'), 'build',
  ...(mac ? ['--bundles', 'app'] : ['--no-bundle']), '--', '--locked',
], {cwd:fixtureDesktop, env:{...processEnv, CARGO_TARGET_DIR:target}, stdio:'inherit'})
assert.equal(build.status, 0, 'Fixture build failed')
const appBundle = join(target, 'release', 'bundle', 'macos', name + '.app')
const bundle = mac ? await realpath(appBundle) : appBundle
const executable = mac
  ? join(bundle, 'Contents', 'MacOS', program)
  : join(target, 'release', program + '.exe')
if (mac) {
  const signature = spawnSync('codesign', ['--verify', '--deep', '--strict', bundle], {stdio:'inherit'})
  assert.equal(signature.status, 0, 'Fixture codesign verification failed')
}

let app
let passed = false
async function request(path, operation) {
  const response = await fetch(home + path, {
    ...(operation ? {method:'POST', body:operation} : {}),
    signal:AbortSignal.timeout(1500),
  })
  assert(response.ok)
  return response.status === 204 ? null : response.json()
}
async function until(label, predicate, limit = 20_000) {
  const end = Date.now() + limit
  let observed
  while (Date.now() < end) {
    if (app?.child.exitCode !== null || app?.child.signalCode) throw Error(label + ': fixture process exited')
    try {
      const state = await request('/__state')
      observed = {
        phase:state.report?.state?.phase,
        followings:state.report?.followings?.status,
        dialog:state.dialog,
        windows:state.report?.windows,
      }
      if (predicate(state)) return state
    } catch { /* The sidecar may still be starting. */ }
    await delay(200)
  }
  throw Error(label + ': fixture state did not arrive ' + JSON.stringify(observed ?? null))
}
async function drive(operation) {
  await request('/__drive', operation)
}
async function boot() {
  assert(await free(), 'Fixture ports 5347/5348 must be available')
  const child = spawn(executable, [], {cwd:dirname(executable), env:processEnv, stdio:'ignore', windowsHide:true})
  const done = once(child, 'exit')
  app = {child, done}
  await until('native IPC', state => !!state.report?.state)
  return child.pid
}
async function serviceStarts() {
  return (await readFile(serviceLog, 'utf8')).trim().split('\n').length
}
async function reopen(window, launchServices = false) {
  const pid = app.child.pid
  const count = await serviceStarts()
  await drive('minimize-' + window)
  await until(window + ' minimized', state => state.report?.windows?.[window]?.minimized === true)

  const duplicate = launchServices
    ? spawn('open', [bundle], {stdio:'ignore'})
    : spawn(executable, ['--ignored-test-argument'], {env:processEnv, stdio:'ignore', windowsHide:true})
  const timeout = new AbortController()
  try {
    const [code] = await Promise.race([
      once(duplicate, 'exit'),
      delay(8000, undefined, {signal:timeout.signal}).then(() => { throw Error('Duplicate host did not exit') }),
    ])
    assert.equal(code, 0)
  } finally {
    timeout.abort()
    if (duplicate.exitCode === null && !duplicate.signalCode) duplicate.kill()
  }
  await until(window + ' refocused', state => {
    const target = state.report?.windows?.[window]
    return target?.minimized === false && target.focused === true
  })
  assert.equal(app.child.pid, pid)
  assert.equal(await serviceStarts(), count, 'Duplicate launch must not start another page service')
}
async function close() {
  await drive('close-main')
  const timer = new AbortController()
  try {
    const [code] = await Promise.race([
      app.done,
      delay(8000, undefined, {signal:timer.signal}).then(() => { throw Error('Fixture did not quit') }),
    ])
    assert.equal(code, 0)
  } finally {
    timer.abort()
  }
  app = null
  assert(await free(), 'Fixture did not release both ports on native exit')
}
const ready = state => state.report?.state?.phase === 'ready'
  && state.report.state.authorized === true && state.report.state.account?.uid === '90099101'
const idle = state => state.report?.state?.phase === 'idle'
  && state.report.state.authorized === false && state.report.followings.status === 'permission'
const complete = state => ready(state) && state.report.followings.status === 'ready'
  && state.report.followings.anchors.map(a => `${a.id}:${a.live}:${a.popularity}`).join(',') === '101:true:88,102:false:null'

try {
  const first = await boot()
  const {report: initial} = await until('initial consent', idle)
  assert.deepEqual(initial.feedbackEnvironment, {
    client: 'desktop',
    version: config.version,
    os: mac ? 'macos' : 'windows',
    arch: { arm64: 'aarch64', x64: 'x86_64', ia32: 'x86' }[process.arch],
  })
  assert.equal(initial.feedbackEnvironmentFrozen, true)
  console.log('PASS native feedback environment: ' + JSON.stringify(initial.feedbackEnvironment))
  console.log('PASS scoped local IPC starts idle without consent')
  await reopen('main')
  console.log('PASS repeat launch restores the original minimized workbench without a second page service')
  if (mac) {
    await reopen('main', true)
    console.log('PASS LaunchServices reopen restores the same minimized workbench')
  }

  await drive('authorize')
  await until('blocked remote IPC', state => state.dialog === 1 && state.scope === 'denied')
  await reopen('login')
  console.log('PASS repeat launch restores the original login dialog ahead of the workbench')
  await drive('close-login')
  await until('native login close', state => idle(state) && state.report.state.error?.includes('取消'))
  console.log('PASS remote login IPC denied and close cancels consent')

  await drive('authorize')
  await until('reopened official window', state => state.dialog === 2)
  await drive('limit-followings')
  await drive('approve')
  await until('rate-limited followings', state => ready(state) && state.report.followings.status === 'error')
  console.log('PASS rate-limited followings stay distinct from consent and an empty list')

  await drive('media')
  const {report:{media}} = await until('room APIs', state => !!state.report?.media)
  assert.equal(media.invalid, null)
  assert.equal(media.emotes.ok, true)
  assert.equal(media.emotes.catalog.source, 'desktop')
  assert.equal(media.emotes.catalog.maxLength, 20)
  assert.deepEqual(media.textLimit, {ok:true, roomId:'101', uid:'90099101', maxLength:40})
  assert.equal(media.noTextLimit.code, 'unavailable')
  assert.deepEqual(media.emotes.catalog.packs.flatMap(pack => pack.emotes.map(emote => emote.unique)), ['room_101_1'])
  assert.equal(media.playback.currentQn, 10000)
  assert.equal(media.playback.playback, 'https://fixture.bilivideo.com/fixture/fmp4/10000.m3u8?fixture=verified')
  assert.deepEqual(media.playback.qualityOptions.map(({qn, url}) => [qn, url]), [
    [150, 'https://fixture.bilivideo.com/fixture/ts/150.m3u8?fixture=verified'],
    [400, 'https://fixture.bilivideo.com/fixture/ts/400.m3u8?fixture=verified'],
    [10000, 'https://fixture.bilivideo.com/fixture/fmp4/10000.m3u8?fixture=verified'],
  ])
  console.log('PASS room APIs remain usable and filter untrusted fields while followings are unavailable')

  await drive('send-ungranted')
  let checked = await until('send without grant', state => state.report?.delivery?.label === 'send-ungranted')
  assert.equal(checked.report.delivery.result.code, 'permission')
  assert.equal(checked.posts.length, 0)

  await drive('send-grant')
  await until('separate send grant', state => state.report?.state?.sendAuthorized === true)
  await drive('send-text')
  checked = await until('native text receipt', state => state.report?.delivery?.label === 'send-text')
  assert.deepEqual(checked.report.delivery.result, {ok:true, messageId:'9007199254740996'})
  assert.deepEqual(checked.posts, [{room:'101', message:'合成弹幕', type:null, csrf:true}])

  await drive('send-emote')
  checked = await until('native emote receipt', state => state.report?.delivery?.label === 'send-emote')
  assert.equal(checked.report.delivery.result.ok, true)
  assert.deepEqual(checked.posts[1], {room:'101', message:'room_101_1', type:'1', csrf:true})

  await drive('send-unknown')
  checked = await until('unknown receipt', state => state.report?.delivery?.label === 'send-unknown')
  assert.equal(checked.report.delivery.result.delivery, 'unknown')
  assert.equal(checked.posts.length, 3, 'Ambiguous result must not retry the platform POST')
  console.log('PASS native send grant, text and emote form, and ambiguous reply without duplicate POST')

  await drive('restore-followings')
  await delay(1100) // Respect the fixture's short backoff from the simulated -352.
  await drive('hold-followings')
  await drive('refresh')
  const whileLoading = await until('authorized playback before followings finish', state =>
    ready(state) && state.report.followings.status === 'loading')
  assert.notEqual(whileLoading.report.state.updatedAt, null)
  await drive('release-followings')
  const fresh = await until('two followed pages', complete)
  assert.equal(fresh.report.state.updatedAt, whileLoading.report.state.updatedAt,
    'Completing following sync must not invalidate in-flight authorized playback')
  assert.deepEqual(fresh.followingRequests.slice(-2), [{page:'1',size:'10'}, {page:'2',size:'10'}])
  assert.equal(fresh.report.followings.anchors[0].avatar, 'https://i0.hdslb.com/bfs/face/test.png')
  assert.equal(fresh.report.followings.anchors[1].avatar, undefined)
  console.log('PASS supported followings page size avoids silent truncation; safe avatars and popularity recover')

  await drive('hold-later-followings')
  await drive('refresh')
  const warmLoading = await until('warm refresh with a delayed second page', state =>
    state.report?.followings?.status === 'loading'
    && state.followingRequests.length === fresh.followingRequests.length + 2
    && state.liveListReads === fresh.liveListReads + 1)
  assert.deepEqual(warmLoading.report.followings.anchors, fresh.report.followings.anchors)
  assert.equal(warmLoading.report.state.updatedAt, fresh.report.state.updatedAt)
  assert.equal(warmLoading.report.state.followingsUpdatedAt, fresh.report.state.followingsUpdatedAt)
  assert.equal(warmLoading.report.state.followingsRevision, warmLoading.report.followings.revision)
  assert.ok(warmLoading.report.followings.revision > fresh.report.followings.revision)
  assert.deepEqual(warmLoading.followingRequests.slice(-2), [{page:'1',size:'10'}, {page:'2',size:'10'}])
  await drive('release-later-followings')
  const warmRefreshed = await until('warm refresh completion', complete)
  assert.equal(warmRefreshed.report.state.updatedAt, fresh.report.state.updatedAt)
  assert.ok(warmRefreshed.report.state.followingsUpdatedAt > fresh.report.state.followingsUpdatedAt)
  await drive('refreshIfStale')
  await delay(500)
  assert.equal((await request('/__state')).followingRequests.length, warmRefreshed.followingRequests.length)
  console.log('PASS warm snapshot stays usable while later pages overlap live reads; recent opens do not re-fetch')

  // A verified navigation deletes the fixture session cookie. The next room request
  // must use this warm window, then survive both forms of a signed-out nav response.
  const warm = await until('bounded idle views', state => complete(state)
    && state.report.windows.probes.length > 0 && state.report.windows.probes.length <= 2)
  await drive('drop-session')
  await drive('refresh')
  const dropped = await until('session lost just after verified identity', state => complete(state)
    && state.report.state.followingsRevision > warm.report.state.followingsRevision)
  assert.deepEqual([...dropped.report.windows.probes].sort(), [...warm.report.windows.probes].sort())
  await drive('transient-nav')
  const started = Date.now()
  await drive('missing-ticket')
  await until('verifying without losing active streams', state => complete(state)
    && state.navigationReads === dropped.navigationReads + 2 && !state.report.ticket)
  await drive('send-during-check')
  const gated = await until('block POST during identity check', state =>
    state.report?.delivery?.label === 'send-during-check')
  assert.equal(gated.report.delivery.result.code, 'unavailable')
  assert.equal(gated.posts.length, 3)
  const recovered = await until('independent identity recovery', state => complete(state) && state.report.ticket)
  assert.ok(Date.now() - started >= 2750)
  assert.deepEqual(recovered.report.ticket, {error:'room-denied'})
  assert.equal(recovered.navigationReads, dropped.navigationReads + 3)
  assert.equal(recovered.report.state.updatedAt, warm.report.state.updatedAt)
  assert.deepEqual(recovered.report.followings.anchors, warm.report.followings.anchors)
  await until('old probes retired after recovery', state =>
    state.report?.windows?.probes?.length === 1 && !warm.report.windows.probes.includes(state.report.windows.probes[0]))
  await drive('transient-nav')
  await drive('refresh')
  const refreshed = await until('warm refresh after two temporary denials', state => complete(state)
    && state.report.state.followingsRevision > recovered.report.state.followingsRevision)
  assert.equal(refreshed.report.state.updatedAt, warm.report.state.updatedAt)
  assert.equal(refreshed.navigationReads, recovered.navigationReads + 4)
  console.log('PASS reused windows, missing session, delayed independent nav recovery, blocked send and stable warm refresh')

  await drive('transient-nav')
  await drive('send-stale-preflight')
  const stale = await until('send preflight crosses a recheck', state =>
    complete(state) && state.report.delivery?.label === 'send-stale-preflight')
  assert.equal(stale.report.delivery.result.code, 'permission')
  assert.equal(stale.posts.length, 3, 'Do not submit a draft across a verification boundary')
  console.log('PASS a recovered session does not submit a draft started before verification')

  await drive('wrong-uid-once')
  await drive('refresh')
  const discarded = await until('transient account mismatch', state =>
    ready(state) && state.report.followings.status === 'error')
  assert.equal(discarded.navigationReads, stale.navigationReads + 2)
  assert.equal(discarded.followingRequests.length, stale.followingRequests.length)
  assert.deepEqual(discarded.report.followings.anchors, stale.report.followings.anchors)
  await drive('refresh')
  const clean = await until('clean read after transient account mismatch', complete)
  assert.equal(clean.report.state.updatedAt, stale.report.state.updatedAt)
  assert.equal(clean.followingRequests.length, stale.followingRequests.length + 2)
  console.log('PASS one wrong UID discards the read, retains the snapshot and allows a clean retry')

  const requestedCloseAt = Date.now()
  await close()
  console.log(`OBS normal main-window close requested ${requestedCloseAt - fresh.approvedAt} ms after synthetic approval; re-open after native exit`)
  const second = await boot()
  try {
    await until('profile and send grant reuse', state => complete(state) && state.report.state.sendAuthorized === true)
  } catch (error) {
    const failed = await request('/__state')
    if (mac && failed.report?.state?.phase === 'expired') {
      await drive('refresh')
      const checked = await until('diagnostic profile read', state => state.navigationReads > failed.navigationReads
        && ['ready', 'expired', 'error'].includes(state.report?.state?.phase), 6000).catch(() => null)
      console.log('OBS same macOS profile on repeat official read: ' + (checked?.report.state.phase ?? 'unobserved'))
    }
    throw error
  }
  assert.notEqual(first, second)
  console.log(`PASS distinct host processes reuse the same isolated profile (${first} → ${second})`)

  await drive('add-account')
  await until('independent second profile opens', state => state.dialog === 1 && state.scope === 'denied')
  await drive('send-while-adding')
  const sendDuringScan = await until('send cannot race with the pending scan', state =>
    state.report?.delivery?.label === 'send-while-adding')
  assert.equal(sendDuringScan.report.delivery.result.code, 'unavailable')
  assert.equal(sendDuringScan.posts.length, 0)
  await drive('close-login')
  const cancelledAdd = await until('cancel add preserves the active profile', state =>
    complete(state) && state.report.picker?.error?.includes('取消'))
  assert.equal(cancelledAdd.report.state.sendAuthorized, true)

  await drive('add-account')
  await until('second profile opens again', state => state.dialog === 2)
  await drive('approve-second')
  const secondComplete = state => state.report?.state?.account?.uid === '90099102'
    && state.report.state.phase === 'ready' && state.report.followings.status === 'ready'
    && state.report.followings.anchors.map(anchor => anchor.id).join(',') === '201,202'
  await until('second profile has separate followings', state => secondComplete(state)
    && state.report.picker?.ok && !state.report.state.sendAuthorized)
  await drive('list-accounts')
  let listed = await until('both valid profiles available', state =>
    state.report?.picker?.accounts?.length === 2)
  assert.deepEqual(listed.report.picker.accounts, [
    {uid:'90099102', name:'第二个虚构账号'},
    {uid:'90099101', name:'虚构账号', avatar:'https://i0.hdslb.com/bfs/face/fixture.png'},
  ])
  await drive('select-90099101')
  await until('switch to first profile and recover its grant', state =>
    complete(state) && state.report.state.sendAuthorized && state.report.picker?.ok)
  await drive('send-wrong-account')
  const staleSend = await until('reject stale send before reaching the provider', state =>
    state.report?.delivery?.label === 'send-wrong-account')
  assert.equal(staleSend.report.delivery.result.code, 'permission')
  assert.equal(staleSend.posts.length, 0)
  await drive('select-90099102')
  await until('switch back without transferring send authorization', state =>
    secondComplete(state) && !state.report.state.sendAuthorized && state.report.picker?.ok)
  // Each switch must check the selected profile, then verify it around the
  // followings read. No extra refresh, and no inherited grant from the old UID.
  for (const uid of ['90099101', '90099102', '90099101', '90099102']) {
    const before = await request('/__state')
    const operation = 'select-' + uid
    await drive(operation)
    const switched = await until('fresh followings after ' + operation, state =>
      state.report?.picker?.operation === operation && state.report.picker.ok
      && (uid === '90099101' ? complete(state) : secondComplete(state)))
    assert.equal(switched.report.state.sendAuthorized, uid === '90099101')
    assert.equal(switched.navigationReads, before.navigationReads + 3)
    assert.equal(switched.followingRequests.length, before.followingRequests.length + 2)
    assert.equal(switched.posts.length, 0)
  }
  console.log('PASS repeated profile switches verify identity around each fresh followings read')
  await close()
  await boot()
  await until('restart restores selected second profile', secondComplete)
  const beforeLogout = await request('/__state')
  await drive('expire-second')
  await drive('refresh')
  const expired = await until('persistent explicit logout', state => state.report?.state?.phase === 'expired')
  assert.equal(expired.navigationReads, beforeLogout.navigationReads + 3)
  assert.equal(expired.report.state.account, null)
  assert.deepEqual(expired.report.followings.anchors, [])
  await drive('list-accounts')
  listed = await until('expired profile filtered', state => state.report?.picker?.accounts?.length === 1)
  assert.equal(listed.report.picker.accounts[0].uid, '90099101')
  await drive('select-90099102')
  await until('expired profile remains unavailable to select', state =>
    state.report?.state?.phase === 'expired' && state.report.picker?.operation === 'select-90099102'
    && state.report.picker.error?.includes('过期'))
  await drive('restore-second')
  await drive('forget')
  await until('forget second profile', idle)
  await drive('select-90099101')
  await until('other profile still authorized after forget', state => complete(state)
    && state.report.state.sendAuthorized && state.report.picker?.ok)
  console.log('PASS multi-profile scan, cancellation, avatar projection, switch, restart, expiry and independent revocation')

  await drive('send-revoke')
  await until('send only revocation', state => complete(state) && !state.report.state.sendAuthorized)
  await drive('send-ungranted')
  checked = await until('send blocked after revocation', state => state.report?.delivery?.label === 'send-ungranted')
  assert.equal(checked.report.delivery.result.code, 'permission')
  assert.equal(checked.posts.length, 0)
  console.log('PASS revoking send alone preserves the Bilibili read session')

  await drive('add-account')
  await until('same-account scan opens separately', state => state.dialog === 1)
  await drive('approve')
  await until('same-account scan completes', state => complete(state)
    && !state.report.state.sendAuthorized
    && state.report.picker?.operation === 'add-account' && state.report.picker.ok)
  await drive('profile-cleanup')
  await until('old copy is retired', state => state.report?.cleanup?.legacyRetired
    && state.report.cleanup.legacyAuthorized)

  const beforeForget = await request('/__state')
  await drive('transient-nav')
  await drive('refresh')
  await until('recheck pending at revocation', state =>
    ready(state) && state.navigationReads === beforeForget.navigationReads + 2)
  await drive('forget')
  const forgotten = await until('completed revocation', state => idle(state) &&
    !state.report.state.purgePending && !state.report.state.sendAuthorized && !state.report.windows.probes.length)
  assert.equal(forgotten.navigationReads, beforeForget.navigationReads + 2, 'Revocation must cancel outstanding checks')
  await drive('profile-cleanup')
  await until('revocation clears the retired copy before restart', state =>
    state.report?.cleanup?.legacyRetired === false && state.report.cleanup.legacyAuthorized === false)
  await close()
  await boot()
  await until('revocation after restart', idle)
  await drive('authorize')
  await until('fresh authorization required', state => state.dialog === 1 && state.report?.state?.phase === 'authorizing')
  await drive('close-login')
  await until('last cancellation', state => idle(state) && state.report.state.error?.includes('取消'))
  await close()
  console.log('PASS revocation clears the WebView session and both test ports are released')
  passed = true
} finally {
  if (app && app.child.exitCode === null && !app.child.signalCode) {
    try { await close() } catch { app?.child.kill() }
  }
  if (passed) await rm(run, {recursive:true})
}
