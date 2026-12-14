// Audience + Bootstrap REAL-BROWSER failover E2E (local, two Rust relays).
//
// Prerequisites: `cargo build --release -p fi-relay` (or set
// FAN_E2E_RELAY_BIN), and this package's dependencies installed
// (`npm ci` in tests/browser/) with Playwright Chromium.
// Run: node tests/browser/audience-failover-e2e.mjs
// Exit 0 = all scenarios passed. Runs in CI as the independent
// `audience-browser-e2e` job (ubuntu-latest, release fi-relay + Playwright
// Chromium).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import WebSocket from 'ws'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PORT_A = 18787
const PORT_B = 18788
const STATIC_PORT = 18799
const INTERNAL = 'e2e-internal-secret-0123456789abcdef'
const CREDENTIAL = 'e2e-credential-secret-0123456789abcde'
const relayBin = process.env.FAN_E2E_RELAY_BIN
  || path.join(root, 'target/release', process.platform === 'win32' ? 'fi-relay.exe' : 'fi-relay')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail
    ? ` -- ${detail}`
    : ''}`)
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(label, fn, timeoutMs = 30000, stepMs = 250) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      last = await fn(); if (last)
        return last
    }
    catch { /* keep polling */ }
    await sleep(stepMs)
  }
  throw new Error(`timeout waiting for: ${label}`)
}
function healthUrl(port) { return `http://127.0.0.1:${port}/health` }
async function health(port) {
  const res = await fetch(healthUrl(port))
  if (!res.ok)
    throw new Error(`health ${port}: ${res.status}`)
  return res.json()
}
async function portFree(port) {
  try { await health(port); return false }
  catch { return true }
}

const children = new Set()
function spawnRelay(port, nodeId, peerUrl) {
  if (!fs.existsSync(relayBin))
    throw new Error(`relay binary missing: ${relayBin}`)
  const child = spawn(relayBin, [], {
    cwd: root,
    env: {
      ...process.env,
      RELAY_HOST: '127.0.0.1',
      RELAY_PORT: String(port),
      RELAY_NODE_ID: nodeId,
      RELAY_PEERS: peerUrl,
      RELAY_INTERNAL_SECRET: INTERNAL,
      RELAY_CREDENTIAL_SECRET: CREDENTIAL,
      RELAY_PUBLIC_URL: `http://127.0.0.1:${port}`,
      RELAY_AUDIENCE_DIR: path.join(root, 'audience'),
      RUST_LOG: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stderr.on('data', d => process.stderr.write(`[relay ${port}] ${d}`))
  children.add(child)
  return child
}
async function killChild(child) {
  if (!child || child.exitCode !== null)
    return
  children.delete(child)
  try { child.kill('SIGKILL') }
  catch { /* already gone */ }
  await waitFor('process exit', () => child.exitCode !== null, 10000, 100).catch(() => {})
}
function startNodes() {
  const a = spawnRelay(PORT_A, 'node-1', `http://127.0.0.1:${PORT_B}`)
  const b = spawnRelay(PORT_B, 'node-2', `http://127.0.0.1:${PORT_A}`)
  return { a, b }
}
async function createSession(port, idem) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': idem },
    body: JSON.stringify({ mode: 'vps-relay' }),
  })
  if (!res.ok)
    throw new Error(`create session ${port}: ${res.status} ${await res.text()}`)
  const body = await res.json()
  const joinUrl = new globalThis.URL(body.joinUrl)
  return {
    sessionId: body.session.id,
    hostToken: body.hostToken,
    epoch: body.sessionEpoch,
    joinToken: joinUrl.searchParams.get('t'),
    singleNode: body.singleNode,
  }
}
function connectHost(port, session, store) {
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}/signal?v=1&role=host&session=${session.sessionId}&token=${session.hostToken}&epoch=${session.epoch}`,
  )
  const entry = { ws, messages: [] }
  ws.on('message', (data) => {
    try { entry.messages.push(JSON.parse(data.toString())) }
    catch { /* ignore */ }
  })
  store.push(entry)
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(entry))
    ws.once('error', reject)
  })
}
function sawBatchWithGamma(entry, gamma) {
  return entry.messages.some(m => m.type === 'relay-batch'
    && (m.events || []).some(e => e.event && e.event.type === 'motion' && e.event.gamma === gamma))
}
function startStaticServer() {
  const mime = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
  }
  const server = http.createServer((req, res) => {
    let file = null
    const pathname = req.url.split('?')[0]
    if (pathname.startsWith('/bootstrap')) {
      file = path.join(root, 'audience', pathname === '/bootstrap'
        ? 'bootstrap.html'
        : path.basename(pathname))
    }
    else if (pathname === '/obs' || pathname === '/obs/') {
      file = path.join(root, 'interactionPage', 'index.html')
    }
    else if (pathname.startsWith('/obs/')) {
      file = path.join(root, 'interactionPage', path.basename(pathname))
    }
    if (!file || !fs.existsSync(file)) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream' })
    fs.createReadStream(file).pipe(res)
  })
  return new Promise(resolve => server.listen(STATIC_PORT, '127.0.0.1', () => resolve(server)))
}

let browser
let staticServer
try {
  for (const p of [PORT_A, PORT_B, STATIC_PORT]) {
    if (!(await portFree(p)))
      throw new Error(`port ${p} already in use -- aborting`)
  }
  console.log(`relay bin: ${relayBin}`)
  let nodes = startNodes()
  await waitFor('health A', async () => (await health(PORT_A)).ok === true)
  await waitFor('health B', async () => (await health(PORT_B)).ok === true)
  staticServer = await startStaticServer()
  browser = await chromium.launch()

  // ---- S1: create session, custom asset, first join (primary normal) ----
  const s1 = await createSession(PORT_A, 'e2e-s1')
  check('S0 session created dual-node', s1.singleNode === false, `singleNode=${s1.singleNode}`)
  const assetBytes = fs.readFileSync(path.join(root, 'audience/lightStick.png'))
  const assetRes = await fetch(`http://127.0.0.1:${PORT_A}/v1/sessions/${s1.sessionId}/asset`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${s1.hostToken}` },
    body: assetBytes,
  })
  check('S1a custom asset upload to primary', assetRes.ok, `status=${assetRes.status}`)
  const dispRes = await fetch(`http://127.0.0.1:${PORT_A}/v1/sessions/${s1.sessionId}/display`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'authorization': `Bearer ${s1.hostToken}` },
    body: JSON.stringify({
      preset: 'custom',
      color: '#ff0000',
      size: 1.2,
      swingAmplitude: 1.1,
      version: 2,
    }),
  })
  check('S1b display PUT on primary', dispRes.ok, `status=${dispRes.status}`)

  const hostsA = []
  const hostsB = []
  const hostA = await connectHost(PORT_A, s1, hostsA)
  await connectHost(PORT_B, s1, hostsB)
  const hostB = hostsB[0]

  const ctx = await browser.newContext({ hasTouch: true })
  const page = await ctx.newPage()
  page.on('pageerror', e => console.log(`[pageerror] ${e.message}`))
  await page.goto(`http://127.0.0.1:${PORT_A}/j/${s1.sessionId}?t=${s1.joinToken}`)
  await waitFor('audience online S1', () => page.evaluate(() => document.getElementById('status')?.dataset.state === 'online'), 20000)
  check('S1 audience first scan/join online on primary', true)

  const clientId1 = await page.evaluate(id => sessionStorage.getItem(`fan-interactify-client:${id}`), s1.sessionId)
  check('S1 clientId persisted (24-hex)', /^[0-9a-f]{24}$/.test(clientId1 || ''), clientId1 || 'none')
  const hA = await health(PORT_A); const hB = await health(PORT_B)
  const shardPort = hA.clients > 0
    ? PORT_A
    : (hB.clients > 0
        ? PORT_B
        : null)
  check('S1 exactly one node holds audience client', (hA.clients + hB.clients) === 1, `A=${hA.clients} B=${hB.clients} shard=${shardPort}`)

  const stick = await page.evaluate(() => {
    const el = document.getElementById('stick')
    return { src: el?.getAttribute('src') || '', natural: el?.naturalWidth || 0 }
  })
  check('S1 custom stick image loaded from a relay node', stick.natural > 0 && stick.src.includes(`/v1/sessions/${s1.sessionId}/asset`), `natural=${stick.natural} src=${stick.src.slice(0, 90)}`)

  await page.evaluate(() => window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', { gamma: 30 })))
  await sleep(400)
  await page.evaluate(() => window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', { gamma: -25 })))
  const shardHostEntry = shardPort === PORT_A
    ? hostA
    : hostB
  await waitFor('motion batch at shard host', () => sawBatchWithGamma(shardHostEntry, 30) || sawBatchWithGamma(shardHostEntry, -25), 10000)
  check('S1 motion from browser reaches host on shard node', true)

  // ---- S2: kill shard node -> failover to peer, same clientId ----
  const survivorPort = shardPort === PORT_A
    ? PORT_B
    : PORT_A
  const killedChild = shardPort === PORT_A
    ? nodes.a
    : nodes.b
  const survivorHostEntry = shardPort === PORT_A
    ? hostB
    : hostA
  await killChild(killedChild)
  await sleep(500)
  await waitFor('audience back online after shard kill', () => page.evaluate(() => document.getElementById('status')?.dataset.state === 'online'), 30000)
  const hs = await health(survivorPort)
  check('S2 audience failed over to surviving node', hs.clients === 1, `survivor=${survivorPort} clients=${hs.clients}`)
  const clientId2 = await page.evaluate(id => sessionStorage.getItem(`fan-interactify-client:${id}`), s1.sessionId)
  check('S2 clientId unchanged after failover (no ghost identity)', clientId2 === clientId1, `${clientId1} -> ${clientId2}`)
  await page.evaluate(() => window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', { gamma: 42 })))
  await waitFor('motion after failover', () => sawBatchWithGamma(survivorHostEntry, 42), 10000)
  check('S2 motion flows again via surviving node host', true)

  // ---- S2b: restart killed node (empty) -> audience stays on survivor ----
  const deadPort = shardPort
  const deadId = shardPort === PORT_A
    ? 'node-1'
    : 'node-2'
  const deadPeer = shardPort === PORT_A
    ? PORT_B
    : PORT_A
  const restarted = spawnRelay(deadPort, deadId, `http://127.0.0.1:${deadPeer}`)
  if (shardPort === PORT_A)
    nodes.a = restarted; else nodes.b = restarted
  await waitFor('restarted node healthy', async () => (await health(deadPort)).ok === true)
  await sleep(2500)
  const stillOnline = await page.evaluate(() => document.getElementById('status')?.dataset.state)
  const hSurv2 = await health(survivorPort)
  check('S2b primary restart does not disrupt survivor audience', stillOnline === 'online' && hSurv2.clients === 1, `state=${stillOnline} clients=${hSurv2.clients}`)

  // ---- S3: both nodes down -> audience shows offline (not online) ----
  await killChild(nodes.a); await killChild(nodes.b)
  await waitFor('audience offline when both relays down', async () => {
    const st = await page.evaluate(() => document.getElementById('status')?.dataset.state)
    return st === 'offline' || st === 'token'
  }, 30000)
  check('S3 both relays down: audience leaves online state', true)
  await ctx.close().catch(() => {})

  // ---- S4: bootstrap with primary down (fixed-entry static simulation) ----
  nodes = startNodes()
  await waitFor('health A (bootstrap phase)', async () => (await health(PORT_A)).ok === true)
  await waitFor('health B (bootstrap phase)', async () => (await health(PORT_B)).ok === true)
  const s4 = await createSession(PORT_A, 'e2e-s4')
  await killChild(nodes.a)
  const ctx2 = await browser.newContext({ hasTouch: true })
  const page2 = await ctx2.newPage()
  const nodesParam = encodeURIComponent(`http://127.0.0.1:${PORT_A},http://127.0.0.1:${PORT_B}`)
  await page2.goto(`http://127.0.0.1:${STATIC_PORT}/bootstrap.html?s=${s4.sessionId}&t=${s4.joinToken}&nodes=${nodesParam}`)
  await waitFor('bootstrap redirect to surviving node', () => page2.url().includes(`127.0.0.1:${PORT_B}/j/${s4.sessionId}`), 20000)
  await waitFor('bootstrap audience online', () => page2.evaluate(() => document.getElementById('status')?.dataset.state === 'online'), 20000)
  check('S4 bootstrap probes past dead primary and lands on holder node', true, page2.url().slice(0, 80))

  // ---- S5: bootstrap with both nodes down -> explicit error text ----
  await killChild(nodes.b)
  const page3 = await ctx2.newPage()
  await page3.goto(`http://127.0.0.1:${STATIC_PORT}/bootstrap.html?s=${s4.sessionId}&t=${s4.joinToken}&nodes=${nodesParam}`)
  await waitFor('bootstrap both-down error text', async () => {
    const t = await page3.evaluate(() => document.getElementById('status')?.textContent || '')
    return t.length > 10 && !t.includes('正在連線')
  }, 20000)
  const errText = await page3.evaluate(() => document.getElementById('status')?.textContent)
  check('S5 bootstrap both-down shows error (not stuck connecting)', true, errText)
  await ctx2.close().catch(() => {})

  // ---- S6: OBS interaction page loads (static mirror of served page) ----
  const ctx3 = await browser.newContext()
  const obs = await ctx3.newPage()
  await obs.goto(`http://127.0.0.1:${STATIC_PORT}/obs/?layer=sticks`)
  // #stage has no size until frame data arrives (no /live backend here);
  // attachment + document load is the meaningful static-serve check. The
  // data plane is covered by crates/fi-core/tests/integration.rs (3001/3002).
  await obs.waitForSelector('#stage', { state: 'attached', timeout: 10000 })
  const obsTitle = await obs.title()
  check('S6 OBS interaction page loads with stage element', obsTitle.length > 0, obsTitle)
  await ctx3.close().catch(() => {})
}
catch (err) {
  console.error(`E2E ERROR: ${err.stack || err}`)
  check(`E2E completed without exception`, false, String(err.message || err))
}
finally {
  for (const c of [...children]) await killChild(c)
  if (browser)
    await browser.close().catch(() => {})
  if (staticServer)
    await new Promise(r => staticServer.close(r))
  const failed = results.filter(r => !r.ok)
  console.log(`\n=== ${results.length - failed.length}/${results.length} checks passed ===`)
  process.exit(failed.length ? 1 : 0)
}
