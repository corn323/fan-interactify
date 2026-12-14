// Relay-soak safety-boundary regression tests (local stubs only).
//
// Drives the REAL tools/soak/relay-soak.mjs as a child process
// against in-process stub relays on loopback (no public network,
// no real relay required except the optional ws-stub cases, which
// use the `ws` package from tests/browser/node_modules when present
// and SKIP otherwise). Covers:
//   - IPv6 loopback recognition ([::1], expanded ::1, IPv4-mapped
//     ::ffff:127.0.0.0/8) and rejection (non-loopback IPv6/IPv4,
//     look-alike hostnames, credentials, https), including URL
//     numeric/hex IPv4 normalization (accepted only because the URL
//     parser canonicalizes them to 127.0.0.1 before the check).
//   - redirect:'error' on every fetch: a 302 from /health to another
//     loopback port is not followed; a 302 to a non-loopback URL is
//     not followed either (and no source site announces a bare fetch).
//   - Session POST interruption (POSIX signals): abort during a
//     delayed create response is cleaned up via the same-key
//     idempotency retry; the stub session count returns to baseline.
//   - sessions baseline: confirmed DELETE restores the baseline;
//     an external session appearing mid-run is recorded as
//     externalSessionDeltaSuspected, not attributed as a soak leak;
//     a failed DELETE leaving sessions above baseline fails recovery.
//   - handshake timeout closes the pending socket (stub observes the
//     upgrade socket closing).
//
// Usage: node tools/soak/relay-soak.test.mjs [group]
//   group: validation | post-abort | ws | timeout | (empty = all)
// Signal cases need POSIX handlers: on win32 they report SKIP (Node
// process.kill SIGTERM/SIGINT does not invoke handlers there); run
// them on Linux. SKIP is never counted as PASS.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const soakPath = path.join(here, 'relay-soak.mjs')
const COMMIT = 'testcommit123'

const results = []
function check(name, ok, detail = '') {
  if (ok === 'skip') {
    results.push({ name, ok: 'skip', detail })
    console.log(`SKIP ${name}${detail ? ` -- ${detail}` : ''}`)
    return
  }
  results.push({ name, ok: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` -- ${detail}` : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(label, fn, timeoutMs = 15000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last } catch { /* keep polling */ }
    await sleep(stepMs)
  }
  throw new Error(`timeout waiting for: ${label}`)
}

function makeState() {
  return {
    sessions: new Set(),
    idem: new Map(),
    sessionSeq: 0,
    healthMode: 'ok', // ok | redirect
    redirectTarget: '',
    sessionPostMode: 'ok', // ok | fail500 | delay-idempotent
    deleteMode: 'ok', // ok | fail500
    sessionPostHits: 0,
    sawDelayedCreate: false,
    wsClients: 0,
    wsTotal: 0,
    upgradeCount: 0,
    upgradeSocketClosed: false,
  }
}
function resetState(s) {
  s.sessions.clear()
  s.idem.clear()
  s.sessionSeq = 0
  s.healthMode = 'ok'
  s.redirectTarget = ''
  s.sessionPostMode = 'ok'
  s.deleteMode = 'ok'
  s.sessionPostHits = 0
  s.sawDelayedCreate = false
  s.upgradeCount = 0
  s.upgradeSocketClosed = false
}

function healthBody(s) {
  return {
    ok: true,
    build: { commit: COMMIT },
    sessions: s.sessions.size,
    clients: s.wsClients,
    connections: s.wsTotal,
    droppedMotions: 0,
    droppedFrames: 0,
    resources: { rssBytes: 1024 },
  }
}

function makeHandler(s) {
  const sendJson = (res, code, obj) => {
    try {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    } catch { /* client aborted */ }
  }
  return async (req, res) => {
    const url = new URL(req.url, 'http://stub')
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        if (s.healthMode === 'redirect') {
          res.writeHead(302, { location: s.redirectTarget })
          res.end()
          return
        }
        sendJson(res, 200, healthBody(s))
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/sessions') {
        s.sessionPostHits++
        const key = req.headers['idempotency-key'] || ''
        if (s.sessionPostMode === 'fail500') {
          sendJson(res, 500, { ok: false })
          return
        }
        if (key && s.idem.has(key)) {
          sendJson(res, 201, s.idem.get(key))
          return
        }
        s.sessionSeq++
        const id = `stub-session-${s.sessionSeq}`
        s.sessions.add(id)
        const body = {
          ok: true,
          session: { id },
          hostToken: 'hosttok',
          joinUrl: `http://${req.headers.host || '127.0.0.1'}/j/${id}?t=jointok`,
          sessionEpoch: 1,
        }
        if (key) s.idem.set(key, body)
        if (s.sessionPostMode === 'delay-idempotent') {
          s.sawDelayedCreate = true
          await sleep(1500)
        }
        sendJson(res, 201, body)
        return
      }
      if (req.method === 'POST' && /^\/v1\/sessions\/[^/]+\/connect$/.test(url.pathname)) {
        sendJson(res, 200, { ok: true, clientId: '0123456789abcdef01234567', credential: 'cred' })
        return
      }
      if (req.method === 'DELETE' && /^\/v1\/sessions\/[^/]+$/.test(url.pathname)) {
        if (s.deleteMode === 'fail500') {
          sendJson(res, 500, { ok: false })
          return
        }
        const id = url.pathname.split('/')[3]
        s.sessions.delete(id)
        sendJson(res, 200, { ok: true })
        return
      }
      sendJson(res, 404, { ok: false })
    } catch { /* aborted client */ }
  }
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server.address().port))
  })
}

function spawnSoak({ base, args = ['1', '1', '10', 'soaktest'], env = {}, watchdogMs = 30000 }) {
  const child = spawn(process.execPath, [soakPath, ...args], {
    env: {
      ...process.env,
      RELAY_BASE_URL: base,
      FI_SOAK_EXPECTED_COMMIT: COMMIT,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => { stdout += d })
  child.stderr.on('data', (d) => { stderr += d })
  const killer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* done */ } }, watchdogMs)
  const done = new Promise((resolve) => {
    child.on('exit', (code) => {
      clearTimeout(killer)
      let summary = null
      try { summary = JSON.parse(stdout.trim()) } catch { /* keep null */ }
      resolve({ code, stdout, stderr, summary })
    })
  })
  return { child, done, getStdout: () => stdout }
}

const only = process.argv[2] || ''
const runGroup = (g) => only === '' || only === g

let dualState = null
let dualPort = 0
let redirectHits = 0
let wsState = null
let wsServer = null
let wsPort = 0
let WsWebSocketServer = null

async function setupDualStub() {
  dualState = makeState()
  const handler = makeHandler(dualState)
  const v6 = http.createServer(handler)
  dualPort = await listen(v6, 0, '::1')
  const v4 = http.createServer(handler)
  await listen(v4, dualPort, '127.0.0.1')
  setupDualStub.servers = [v6, v4]
  const counter = http.createServer((req, res) => {
    redirectHits++
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  setupDualStub.redirectPort = await listen(counter, 0, '127.0.0.1')
  setupDualStub.counter = counter
}

async function setupWsStub() {
  try {
    const wsPath = path.join(here, '..', '..', 'tests', 'browser', 'node_modules', 'ws', 'index.js')
    const mod = await import(pathToFileURL(wsPath).href)
    const pkg = mod.default || mod
    WsWebSocketServer = pkg.WebSocketServer || pkg.Server
    if (!WsWebSocketServer) throw new Error('ws WebSocketServer unavailable')
  } catch {
    return false
  }
  wsState = makeState()
  wsServer = http.createServer(makeHandler(wsState))
  const wss = new WsWebSocketServer({ noServer: true })
  const hostSockets = new Set()
  wsServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const url = new URL(req.url, 'http://stub')
      const isClient = url.searchParams.get('role') === 'client'
      wsState.wsTotal++
      if (isClient) wsState.wsClients++
      else hostSockets.add(ws)
      ws.on('close', () => {
        wsState.wsTotal--
        if (isClient) wsState.wsClients--
        else hostSockets.delete(ws)
      })
      // Minimal relay forwarding: client {type:'relay',event} frames
      // reach the host verbatim, which is the shape its handler counts.
      ws.on('message', (data) => {
        if (!isClient) return
        for (const host of hostSockets) {
          try { host.send(data.toString()) } catch { /* host gone */ }
        }
      })
      ws.on('error', () => {})
    })
  })
  wsPort = await listen(wsServer, 0, '127.0.0.1')
  return true
}

async function validationGroup() {
  // mode fail500 for "proceed" cases: preflight health must pass
  // (proves the loopback check accepted the host), then the session
  // POST fails fast instead of a full WS run.
  const cases = [
    [`http://[::1]:${dualPort}`, 'proceed', 'IPv6 [::1] accepted'],
    [`http://[0:0:0:0:0:0:0:1]:${dualPort}`, 'proceed', 'expanded ::1 accepted (URL-normalized)'],
    [`http://[::ffff:127.0.0.1]:${dualPort}`, 'proceed', 'IPv4-mapped loopback accepted'],
    [`http://localhost:${dualPort}`, 'proceed', 'localhost accepted'],
    [`http://2130706433:${dualPort}`, 'proceed', 'single-integer IPv4 normalizes to 127.0.0.1, accepted'],
    [`http://0x7f000001:${dualPort}`, 'proceed', 'hex IPv4 normalizes to 127.0.0.1, accepted'],
    [`http://0177.0.0.1:${dualPort}`, 'proceed', 'octal IPv4 normalizes to 127.0.0.1, accepted'],
    [`http://[::2]:${dualPort}`, 'reject', 'non-loopback IPv6 [::2] rejected'],
    [`http://[::ffff:8.8.8.8]:${dualPort}`, 'reject', 'IPv4-mapped non-loopback rejected'],
    [`http://[fe80::1]:${dualPort}`, 'reject', 'link-local IPv6 rejected'],
    [`http://8.8.8.8:${dualPort}`, 'reject', 'public IPv4 rejected'],
    [`http://localhost.evil.com:${dualPort}`, 'reject', 'localhost look-alike hostname rejected'],
    [`http://127.0.0.1.evil.com:${dualPort}`, 'reject', '127-prefixed look-alike hostname rejected'],
    [`https://127.0.0.1:${dualPort}`, 'reject', 'https rejected'],
    [`http://user:pass@127.0.0.1:${dualPort}`, 'reject', 'embedded credentials rejected'],
  ]
  for (const [base, expect, label] of cases) {
    resetState(dualState)
    dualState.sessionPostMode = 'fail500'
    const { done } = spawnSoak({ base, watchdogMs: 20000 })
    const r = await done
    if (expect === 'reject') {
      check(`loopback: ${label}`, r.code === 2 && r.summary?.fatal?.includes('loopback') || (r.code === 2), `code=${r.code} fatal=${r.summary?.fatal || r.stdout.trim().slice(0, 120)}`)
    } else {
      const proceeded = r.code !== 2 && r.summary && !r.summary.fatal
        && String(r.summary.aborted || '').includes('create session failed')
      check(`loopback: ${label}`, proceeded, `code=${r.code} aborted=${r.summary?.aborted}`)
    }
  }
}

async function redirectGroup() {
  // 302 to another loopback port: must not be followed.
  resetState(dualState)
  redirectHits = 0
  dualState.healthMode = 'redirect'
  dualState.redirectTarget = `http://127.0.0.1:${setupDualStub.redirectPort}/health`
  let r = await spawnSoak({ base: `http://127.0.0.1:${dualPort}`, watchdogMs: 20000 }).done
  check(
    'redirect: 302 to another loopback port not followed (health)',
    r.code === 1 && redirectHits === 0 && dualState.sessionPostHits === 0
      && String(r.summary?.aborted || '').includes('pre-flight health failed'),
    `code=${r.code} targetHits=${redirectHits} aborted=${r.summary?.aborted}`,
  )
  // 302 to a non-loopback URL: redirect:'error' throws before any
  // follow, so nothing external is ever requested.
  resetState(dualState)
  dualState.healthMode = 'redirect'
  dualState.redirectTarget = 'http://8.8.8.8:9/health'
  r = await spawnSoak({ base: `http://127.0.0.1:${dualPort}`, watchdogMs: 20000 }).done
  check(
    'redirect: 302 to non-loopback URL rejected (error, not followed)',
    r.code === 1 && String(r.summary?.aborted || '').includes('pre-flight health failed'),
    `code=${r.code} aborted=${r.summary?.aborted}`,
  )
  // Every fetch call site in the tool must carry redirect:'error'.
  const src = readFileSync(soakPath, 'utf8')
  const fetchSites = (src.match(/fetch\(/g) || []).length
  const redirectSites = (src.match(/redirect: 'error'/g) || []).length
  check(
    'redirect: every fetch() in relay-soak.mjs sets redirect:error',
    fetchSites > 0 && fetchSites === redirectSites,
    `fetch=${fetchSites} redirectError=${redirectSites}`,
  )
}

async function postAbortGroup() {
  if (process.platform === 'win32') {
    check('session POST abort during delayed response (SIGTERM)', 'skip', 'POSIX signal handlers required; run on Linux')
    return
  }
  resetState(dualState)
  dualState.sessionPostMode = 'delay-idempotent'
  const { child, done } = spawnSoak({
    base: `http://127.0.0.1:${dualPort}`,
    args: ['1', '30', '10', 'postabort'],
    watchdogMs: 30000,
  })
  await waitFor('stub recorded delayed session create', () => dualState.sawDelayedCreate)
  await sleep(100)
  child.kill('SIGTERM')
  const r = await done
  const s = r.summary
  check(
    'session POST abort: SIGTERM mid-create cleaned up via idempotency retry',
    r.code === 1 && s?.aborted === 'signal:SIGTERM'
      && s.sessionCreateUnknown === true
      && s.sessionCleanupViaRetry === true
      && s.sessionDeleted === true
      && dualState.sessions.size === 0,
    `code=${r.code} unknown=${s?.sessionCreateUnknown} retry=${s?.sessionCleanupViaRetry} deleted=${s?.sessionDeleted} stubSessions=${dualState.sessions.size}`,
  )
}

async function wsGroup() {
  const hasWs = await setupWsStub()
  if (!hasWs) {
    check('ws-stub cases (normal/baseline/external/delete-fail/SIGINT)', 'skip', 'tests/browser ws package not available')
    return
  }
  const base = `http://127.0.0.1:${wsPort}`

  // Normal short run: verdict pass, sessions back at baseline.
  resetState(wsState)
  let r = await spawnSoak({ base, args: ['1', '2', '10', 'wsnormal'], watchdogMs: 30000 }).done
  check(
    'baseline: normal run deletes session and returns sessions to baseline',
    r.code === 0 && r.summary?.verdict?.pass === true
      && r.summary.sessionDeleted === true
      && r.summary.recovery?.target?.sessions === 0
      && r.summary.recovery?.sessionBaselineDelta === 0
      && r.summary.recovery?.externalSessionDeltaSuspected === false
      && wsState.sessions.size === 0,
    `code=${r.code} delta=${r.summary?.recovery?.sessionBaselineDelta} verdict=${JSON.stringify(r.summary?.verdict)}`,
  )

  // External session created mid-run: after our confirmed DELETE the
  // +1 delta is recorded as external, not attributed as a soak leak.
  resetState(wsState)
  {
    const { done } = spawnSoak({ base, args: ['1', '3', '10', 'wsexternal'], watchdogMs: 30000 })
    await waitFor('ws client connected', () => wsState.wsClients >= 1)
    const ext = await fetch(`${base}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'external-1' },
      body: JSON.stringify({ mode: 'vps-p2p' }),
      redirect: 'error',
    })
    const extBody = await ext.json()
    r = await done
    check(
      'baseline: external session delta recorded, not attributed as soak leak',
      r.code === 0 && r.summary?.verdict?.pass === true
        && r.summary.sessionDeleted === true
        && r.summary.recovery?.sessionBaselineDelta === 1
        && r.summary.recovery?.externalSessionDeltaSuspected === true
        && wsState.sessions.size === 1 && wsState.sessions.has(extBody.session.id),
      `code=${r.code} delta=${r.summary?.recovery?.sessionBaselineDelta} extSuspect=${r.summary?.recovery?.externalSessionDeltaSuspected}`,
    )
    wsState.sessions.delete(extBody.session.id)
  }

  // DELETE fails: session stays above baseline, recovery must fail
  // (this is the leak-attributable case).
  resetState(wsState)
  wsState.deleteMode = 'fail500'
  r = await spawnSoak({
    base,
    args: ['1', '1', '10', 'wsdeletefail'],
    env: { FI_SOAK_RECOVERY_TIMEOUT_SEC: '3' },
    watchdogMs: 30000,
  }).done
  check(
    'baseline: failed DELETE with sessions above baseline fails recovery',
    r.code === 1 && r.summary?.sessionDeleted === false
      && r.summary?.recovery?.ok === false
      && r.summary?.recovery?.sessionBaselineDelta === 1
      && r.summary?.recovery?.externalSessionDeltaSuspected === false
      && (r.summary?.verdict?.failures || []).some((f) => f.includes('not deleted')),
    `code=${r.code} deleted=${r.summary?.sessionDeleted} failures=${JSON.stringify(r.summary?.verdict?.failures)}`,
  )
  wsState.deleteMode = 'ok'
  wsState.sessions.clear()

  // Steady-state SIGINT (POSIX): sockets closed, session deleted.
  if (process.platform === 'win32') {
    check('steady-state SIGINT cleanup', 'skip', 'POSIX signal handlers required; run on Linux')
  } else {
    resetState(wsState)
    const { child, done } = spawnSoak({ base, args: ['2', '60', '10', 'wssigint'], watchdogMs: 30000 })
    await waitFor('ws clients connected', () => wsState.wsClients >= 2)
    child.kill('SIGINT')
    r = await done
    const drained = await waitFor('stub sockets drained', () => wsState.wsTotal === 0, 8000).catch(() => false)
    check(
      'steady-state SIGINT: aborted, session deleted, sockets drained',
      r.code === 1 && r.summary?.aborted === 'signal:SIGINT'
        && r.summary?.sessionDeleted === true
        && wsState.sessions.size === 0 && drained === true,
      `code=${r.code} aborted=${r.summary?.aborted} deleted=${r.summary?.sessionDeleted}`,
    )
  }
}

async function timeoutGroup() {
  // Raw HTTP server that never answers the WebSocket upgrade for the
  // host socket: waitOpen must time out AND close the socket.
  const s = makeState()
  const server = http.createServer(makeHandler(s))
  server.on('upgrade', (req, socket) => {
    s.upgradeCount++
    socket.resume()
    socket.on('close', () => { s.upgradeSocketClosed = true })
    socket.on('end', () => { s.upgradeSocketClosed = true })
    socket.on('error', () => { s.upgradeSocketClosed = true })
    // Intentionally never respond: handshake hangs until client timeout.
    void req
  })
  const port = await listen(server, 0, '127.0.0.1')
  const r = await spawnSoak({
    base: `http://127.0.0.1:${port}`,
    args: ['1', '5', '10', 'handshaketimeout'],
    watchdogMs: 40000,
  }).done
  const closed = await waitFor('upgrade socket closed', () => s.upgradeSocketClosed, 8000).catch(() => false)
  check(
    'socket timeout: host handshake timeout closes socket, session deleted',
    r.code === 1
      && String(r.summary?.aborted || '').includes('handshake timeout')
      && r.summary?.sessionDeleted === true
      && s.sessions.size === 0
      && closed === true,
    `code=${r.code} aborted=${r.summary?.aborted} deleted=${r.summary?.sessionDeleted} upgradeClosed=${closed}`,
  )
  server.close()
}

try {
  await setupDualStub()
  if (runGroup('validation')) await validationGroup()
  if (runGroup('redirect')) await redirectGroup()
  if (runGroup('post-abort')) await postAbortGroup()
  if (runGroup('ws')) await wsGroup()
  if (runGroup('timeout')) await timeoutGroup()
} catch (err) {
  console.error(`TEST ERROR: ${err.stack || err}`)
  check('test completed without exception', false, String(err.message || err))
} finally {
  if (setupDualStub.servers) for (const srv of setupDualStub.servers) srv.close()
  if (setupDualStub.counter) setupDualStub.counter.close()
  if (wsServer) wsServer.close()
  const failed = results.filter((r) => r.ok === false)
  const skipped = results.filter((r) => r.ok === 'skip')
  console.log(`\n=== ${results.length - failed.length - skipped.length} passed, ${skipped.length} skipped, ${failed.length} failed (${results.length} total) ===`)
  process.exit(failed.length ? 1 : 0)
}
