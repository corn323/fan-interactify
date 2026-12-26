// Real Tauri/WebView2 host-operation verification for the three manual
// checkpoints left open by the 2.1.0 acceptance rounds:
//   1. prediction correction re-scores the leaderboard,
//   2. word-cloud host removal drops the approved word everywhere,
//   3. host block/unblock of a Q&A asker (blocked submits are rejected,
//      unblocking restores them, other participants are unaffected).
//
// The host side is the compiled desktop app driven through WebDriver
// (official tauri-driver, same stack as run-e2e.mjs); activities are
// created and operated with real UI clicks. Audience side is two raw
// signal-WS clients against two local fi-relay nodes speaking the
// interaction protocol (join + actions), plus the loopback OBS
// /interaction/live feed for the public-filter assertions. Local relays
// only — never production. Exit 0 = all checks passed.
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { remote } from 'webdriverio'
import WebSocket from 'ws'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../..')
const exe = process.platform === 'win32' ? '.exe' : ''
const APP_BINARY = process.env.FAN_E2E_APP_BIN
  || path.join(root, 'target/release', `fan-interactify-desktop${exe}`)
const RELAY_BIN = process.env.FAN_E2E_RELAY_BIN
  || path.join(root, 'target/release', `fi-relay${exe}`)
const PORT_A = Number(process.env.FAN_E2E_RELAY_PORT_A || 18789)
const PORT_B = Number(process.env.FAN_E2E_RELAY_PORT_B || 18790)
const DRIVER_PORT = Number(process.env.FAN_E2E_DRIVER_PORT || 4445)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` -- ${detail}` : ''}`)
  if (!ok) throw new Error(`${name}${detail ? `: ${detail}` : ''}`)
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
function portFree(port) {
  return new Promise(resolve => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)))
  })
}
async function waitUntil(label, fn, timeoutMs = 30000, stepMs = 250) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const v = await fn()
      if (v) return v
    } catch { /* keep polling */ }
    await sleep(stepMs)
  }
  throw new Error(`timeout waiting for: ${label}`)
}

function findOnPath(name) {
  for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const p = path.join(d, name)
    if (fs.existsSync(p)) return p
  }
  return null
}
function ensureTauriDriver() {
  const cargoBin = path.join(os.homedir(), '.cargo', 'bin')
  for (const c of [findOnPath(`tauri-driver${exe}`), path.join(cargoBin, `tauri-driver${exe}`)]) {
    if (c && fs.existsSync(c)) return c
  }
  throw new Error('tauri-driver not found; install with `cargo install tauri-driver --locked` (run-e2e.mjs auto-installs it)')
}
function ensureMsEdgeDriverDir() {
  // Same cache layout as run-e2e.mjs: %TEMP%/msedgedriver/<version>/.
  const cacheBase = path.join(os.tmpdir(), 'msedgedriver')
  const pv = spawnSync('powershell', ['-NoProfile', '-Command',
    "(Get-ItemProperty 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -ErrorAction SilentlyContinue).pv"],
    { encoding: 'utf8' }).stdout?.trim()
  if (pv && fs.existsSync(path.join(cacheBase, pv, `msedgedriver${exe}`))) {
    return path.join(cacheBase, pv)
  }
  const onPath = findOnPath(`msedgedriver${exe}`)
  if (onPath) return path.dirname(onPath)
  if (fs.existsSync(cacheBase)) {
    const dirs = fs.readdirSync(cacheBase)
      .map(d => path.join(cacheBase, d))
      .filter(d => fs.existsSync(path.join(d, `msedgedriver${exe}`)))
      .sort()
    if (dirs.length) return dirs[dirs.length - 1]
  }
  throw new Error('msedgedriver not found (run run-e2e.mjs once to provision it)')
}

// ---------- relays (mirrors run-e2e.mjs spawnRelay) ----------
const children = new Set()
function spawnRelay(port, nodeId, peerPort) {
  const child = spawn(RELAY_BIN, [], {
    cwd: root,
    env: {
      ...process.env,
      RELAY_HOST: '127.0.0.1',
      RELAY_PORT: String(port),
      RELAY_NODE_ID: nodeId,
      RELAY_PEERS: `http://127.0.0.1:${peerPort}`,
      RELAY_INTERNAL_SECRET: process.env.FAN_E2E_INTERNAL_SECRET,
      RELAY_CREDENTIAL_SECRET: process.env.FAN_E2E_CREDENTIAL_SECRET,
      RELAY_PUBLIC_URL: `http://127.0.0.1:${port}`,
      RELAY_AUDIENCE_DIR: path.join(root, 'audience'),
      RELAY_MAX_ACTIVE_SESSIONS_PER_IP: '50',
      RELAY_CREATE_LIMIT: '1000',
      RUST_LOG: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stderr.on('data', d => process.stderr.write(`[relay ${port}] ${d}`))
  children.add(child)
  return child
}
async function killChild(child) {
  if (!child || child.exitCode !== null) return
  children.delete(child)
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else child.kill('SIGKILL')
  } catch { /* already gone */ }
  await waitUntil('process exit', () => child.exitCode !== null, 10000, 100).catch(() => {})
}

// ---------- audience / OBS WS clients ----------
function innerOf(frame) {
  return (frame && typeof frame === 'object' && frame.message) ? frame.message : frame
}
function snapshotOf(frame) {
  const inner = innerOf(frame)
  return inner?.snapshot ?? frame?.snapshot ?? null
}
class FrameClient {
  constructor(label) {
    this.label = label
    this.frames = []
    this.ws = null
  }
  attach(ws) {
    this.ws = ws
    ws.on('message', d => {
      try { this.frames.push(JSON.parse(d.toString())) } catch { /* ignore */ }
    })
  }
  send(obj) {
    this.ws.send(JSON.stringify(obj))
  }
  rawText() {
    return this.frames.map(f => JSON.stringify(f)).join('\n')
  }
  latestSnapshot() {
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const s = snapshotOf(this.frames[i])
      if (s) return s
    }
    return null
  }
  async waitFrame(label, pred, timeoutMs = 30000) {
    return waitUntil(label, () => this.frames.find(pred) ?? null, timeoutMs, 100)
  }
  async waitSnapshot(label, pred, timeoutMs = 30000) {
    return waitUntil(label, () => {
      const hit = this.frames.find(f => {
        const s = snapshotOf(f)
        return s && pred(s, f)
      })
      return hit ? snapshotOf(hit) : null
    }, timeoutMs, 100)
  }
}

let browser = null
let driverProc = null
let dataDir = null
const clients = []

async function clickButtonByText(text) {
  const btn = await browser.$(`//button[normalize-space()='${text}']`)
  await btn.waitForDisplayed({ timeout: 15000 })
  await browser.waitUntil(async () => btn.isEnabled(), {
    timeout: 15000, timeoutMsg: `button enabled: ${text}`, interval: 250,
  })
  await btn.click()
}
async function clickInModuleEntry(text) {
  const clicked = await browser.execute(t => {
    const btn = [...document.querySelectorAll('.module-entry button')]
      .find(b => (b.textContent || '').trim() === t)
    if (!btn) return false
    btn.click()
    return true
  }, text)
  if (!clicked) throw new Error(`module entry button not found: ${text}`)
}
async function hostSnapshot() {
  return browser.executeAsync(async done => {
    try {
      done((await window.__TAURI_INTERNALS__.invoke('interaction_get_state')).snapshot)
    } catch (e) {
      done({ error: String(e) })
    }
  })
}
async function waitHost(label, pred, timeoutMs = 30000) {
  return waitUntil(label, async () => {
    const s = await hostSnapshot()
    return s && !s.error && pred(s) ? s : null
  }, timeoutMs, 250)
}
async function setInputValue(selector, value) {
  const ok = await browser.execute((sel, v) => {
    const el = document.querySelector(sel)
    if (!el) return false
    el.focus()
    el.value = v
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  }, selector, value)
  if (!ok) throw new Error(`input not found: ${selector}`)
}
async function rowButton(rowText, buttonText) {
  const btn = await browser.$(
    `//div[contains(@class,'moderation-row')][.//span[contains(@class,'moderation-text')][contains(normalize-space(.),'${rowText}')]]//button[normalize-space()='${buttonText}']`,
  )
  await btn.waitForDisplayed({ timeout: 15000 })
  await browser.waitUntil(async () => btn.isEnabled(), {
    timeout: 15000, timeoutMsg: `row button enabled: ${buttonText} on ${rowText}`, interval: 250,
  })
  await btn.click()
}
async function selectInInteraction(value) {
  // The reveal/correction select is the only .select-input on the page in
  // those states; wait until enabled (busy=false), then select by value.
  const sel = await browser.$('.interaction-page select.select-input')
  await sel.waitForDisplayed({ timeout: 15000 })
  await browser.waitUntil(async () => sel.isEnabled(), {
    timeout: 15000, timeoutMsg: 'interaction select enabled', interval: 250,
  })
  await sel.selectByAttribute('value', value)
  await browser.waitUntil(async () => (await sel.getValue()) === value, {
    timeout: 15000, timeoutMsg: `interaction select value=${value}`, interval: 250,
  })
}

try {
  if (process.platform !== 'win32') throw new Error('this verification currently supports Windows only (tauri-driver + Edge WebDriver)')
  if (!fs.existsSync(APP_BINARY)) throw new Error(`Tauri app binary not found: ${APP_BINARY} (cd desktop && npm run tauri build -- --no-bundle)`)
  if (!fs.existsSync(RELAY_BIN)) throw new Error(`fi-relay binary not found: ${RELAY_BIN} (cargo build --release -p fi-relay --locked)`)
  for (const port of [PORT_A, PORT_B, DRIVER_PORT]) {
    if (!(await portFree(port))) throw new Error(`port ${port} already in use -- aborting`)
  }
  process.env.FAN_E2E_INTERNAL_SECRET = crypto.randomBytes(24).toString('hex')
  process.env.FAN_E2E_CREDENTIAL_SECRET = crypto.randomBytes(24).toString('hex')
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interaction-webview2-'))
  const relayUrls = `http://127.0.0.1:${PORT_A},http://127.0.0.1:${PORT_B}`

  spawnRelay(PORT_A, 'node-1', PORT_B)
  spawnRelay(PORT_B, 'node-2', PORT_A)
  for (const port of [PORT_A, PORT_B]) {
    await waitUntil(`relay health ${port}`, async () => {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      return res.ok && (await res.json()).ok === true
    }, 30000)
  }

  const driverEnv = {
    ...process.env,
    PATH: `${ensureMsEdgeDriverDir()};${path.join(os.homedir(), '.cargo', 'bin')};${process.env.PATH || ''}`,
    FI_USER_DATA_DIR: dataDir,
    FAN_INTERACTIFY_RELAY_URLS: relayUrls,
    FAN_INTERACTIFY_RELAY_HOST_KEY: '',
    FAN_INTERACTIFY_BOOTSTRAP_URL: '',
  }
  delete driverEnv.FAN_E2E_INTERNAL_SECRET
  delete driverEnv.FAN_E2E_CREDENTIAL_SECRET
  driverProc = spawn(ensureTauriDriver(), ['--port', String(DRIVER_PORT)], { env: driverEnv, stdio: ['ignore', 'ignore', 'pipe'] })
  driverProc.stderr.on('data', d => process.stderr.write(`[tauri-driver] ${d}`))
  children.add(driverProc)
  await waitUntil('tauri-driver listening', async () => new Promise(resolve => {
    const req = http.get(`http://127.0.0.1:${DRIVER_PORT}/status`, res => { res.resume(); resolve(true) })
    req.on('error', () => resolve(false))
  }), 30000)

  browser = await remote({
    hostname: '127.0.0.1', port: DRIVER_PORT, logLevel: 'warn',
    capabilities: { 'tauri:options': { application: APP_BINARY } },
    connectionRetryTimeout: 30000, connectionRetryCount: 1,
  })
  await waitUntil('home page ready', async () => {
    try { return await browser.execute(() => !!document.querySelector('.home-title')) } catch { return false }
  }, 30000)
  await browser.execute(() => {
    window.__e2eErrors = []
    window.addEventListener('error', e => window.__e2eErrors.push(String(e.message || e.error || 'error')))
    window.addEventListener('unhandledrejection', e => window.__e2eErrors.push(`unhandledrejection: ${e.reason}`))
  })

  // Settings: vps-relay against the local nodes, then start service.
  await clickButtonByText('設定')
  await browser.$('.settings-page').waitForDisplayed({ timeout: 15000 })
  const modeSelect = await browser.$('.tunnel-mode-select')
  await modeSelect.waitForDisplayed({ timeout: 15000 })
  await browser.waitUntil(async () => modeSelect.isEnabled(), {
    timeout: 15000, timeoutMsg: 'tunnel mode select enabled', interval: 250,
  })
  await modeSelect.selectByAttribute('value', 'vps-relay')
  await browser.waitUntil(async () => (await modeSelect.getValue()) === 'vps-relay', {
    timeout: 15000, timeoutMsg: 'tunnel mode persisted as vps-relay', interval: 250,
  })
  check('local vps-relay mode selected', true)
  await clickButtonByText('啟動服務')
  await browser.waitUntil(async () => {
    try {
      const el = await browser.$('.status-line')
      return (await el.getText()).includes('已連線')
    } catch { return false }
  }, { timeout: 60000, timeoutMsg: 'service online', interval: 250 })
  check('service online via local relays', true)

  // Interaction page: join URL + two audience clients + OBS feed.
  await clickButtonByText('直播互動')
  await browser.$('.interaction-page').waitForDisplayed({ timeout: 15000 })
  await browser.waitUntil(async () => {
    try {
      const t = await (await browser.$('.join-panel .share-url')).getText()
      return t.includes('/interactive/')
    } catch { return false }
  }, { timeout: 30000, timeoutMsg: 'interaction join URL shown', interval: 250 })
  const joinUrlText = await (await browser.$('.join-panel .share-url')).getText()
  const joinUrl = new URL(joinUrlText.trim())
  const sessionId = joinUrl.searchParams.get('s')
  const joinToken = joinUrl.searchParams.get('t')
  check('interaction join URL present', !!sessionId && !!joinToken, joinUrl.origin)

  async function connectAudience(label, nickname) {
    const credRes = await fetch(`${joinUrl.origin}/v1/sessions/${sessionId}/connect?t=${encodeURIComponent(joinToken)}`, { method: 'POST' })
    if (credRes.status !== 200) throw new Error(`${label} connect credential failed: ${credRes.status}`)
    const cred = await credRes.json()
    const shardOrigin = cred.shardUrl ? new URL(cred.shardUrl).origin : joinUrl.origin
    const client = new FrameClient(label)
    const ws = new WebSocket(
      `${shardOrigin.replace(/^http/, 'ws')}/signal?session=${sessionId}&role=client&v=1&cid=${cred.clientId}&credential=${encodeURIComponent(cred.credential)}`,
    )
    client.attach(ws)
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    client.send({ type: 'interaction', message: { type: 'join', nickname } })
    const welcome = await client.waitFrame(`${label} welcome`, f => innerOf(f)?.participantId)
    client.participantId = innerOf(welcome).participantId
    clients.push(client)
    return client
  }
  const audA = await connectAudience('A', '驗收甲')
  const audB = await connectAudience('B', '驗收乙')
  check('two audience participants joined', !!audA.participantId && !!audB.participantId && audA.participantId !== audB.participantId)

  const obs = new FrameClient('OBS')
  const obsWs = new WebSocket('ws://127.0.0.1:3002/interaction/live')
  obs.attach(obsWs)
  await new Promise((resolve, reject) => { obsWs.once('open', resolve); obsWs.once('error', reject) })
  await obs.waitSnapshot('OBS initial snapshot', () => true)
  check('OBS live feed connected (loopback)', true)

  const sendAction = (client, activityId, requestId, action) =>
    client.send({ type: 'interaction', message: { type: 'action', activityId, requestId, action } })

  // ---------- 1. prediction correction re-scores ----------
  await clickInModuleEntry('預測')
  await browser.$('.create-form').waitForDisplayed({ timeout: 15000 })
  await setInputValue('.create-form input[type="text"]', '驗收預測')
  // Prediction option inputs are the .option-row text inputs in the form.
  await browser.execute(() => {
    const inputs = [...document.querySelectorAll('.create-form .option-row input[type="text"]')]
    if (inputs.length < 2) throw new Error(`expected >=2 option inputs, got ${inputs.length}`)
    const labels = ['驗收甲選項', '驗收乙選項']
    inputs.slice(0, 2).forEach((el, i) => {
      el.focus()
      el.value = labels[i]
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    })
  })
  await clickButtonByText('建立活動')
  const draft = await waitHost('prediction draft', s =>
    s.primaryActivity?.kind === 'prediction' && s.primaryActivity?.status === 'draft')
  const pred = draft.primaryActivity
  const optA = pred.options.find(o => o.label === '驗收甲選項')
  const optB = pred.options.find(o => o.label === '驗收乙選項')
  check('prediction draft created via host UI', !!optA && !!optB, `activity=${pred.id}`)
  await clickButtonByText('開始活動')
  await audA.waitSnapshot('A sees prediction open', s => s.primaryActivity?.id === pred.id && s.primaryActivity?.status === 'open')
  sendAction(audA, pred.id, 'pred-a1', { kind: 'choice', optionId: optA.id })
  sendAction(audB, pred.id, 'pred-b1', { kind: 'choice', optionId: optB.id })
  await waitHost('prediction submitted by both', s => s.primaryActivity?.submittedCount === 2)
  check('both predictions submitted', true)
  // Pre-reveal privacy: no correctOptionId in OBS frames so far.
  check('OBS has no correct answer before reveal', !obs.frames.some(f => {
    const a = snapshotOf(f)?.primaryActivity
    return a?.id === pred.id && a?.correctOptionId
  }))
  await clickButtonByText('鎖定預測')
  await waitHost('prediction locked', s => s.primaryActivity?.status === 'locked')
  await selectInInteraction(optA.id)
  await clickButtonByText('揭曉並計分')
  const revealedA = await waitHost('prediction revealed A', s =>
    s.primaryActivity?.status === 'revealed' && s.primaryActivity?.correctOptionId === optA.id)
  const scoreOf = (snap, pid) => snap.leaderboard?.find(e => e.participantId === pid)?.score ?? 0
  check('reveal(A) scores A=10 B=0 correctCount=1',
    revealedA.primaryActivity.correctCount === 1
    && scoreOf(revealedA, audA.participantId) === 10
    && scoreOf(revealedA, audB.participantId) === 0,
    JSON.stringify(revealedA.leaderboard))
  await obs.waitSnapshot('OBS sees reveal A', s => s.primaryActivity?.correctOptionId === optA.id)
  await audB.waitSnapshot('B sees reveal A', s => s.primaryActivity?.correctOptionId === optA.id)
  // Correction guard: choosing the current correct answer keeps the
  // rescore button disabled (no accidental no-op/error click path).
  await selectInInteraction(optA.id)
  const correctionBtn = await browser.$("//button[normalize-space()='修正結果並重新計分']")
  check('rescore disabled when correction == current answer', !(await correctionBtn.isEnabled()))
  await selectInInteraction(optB.id)
  await clickButtonByText('修正結果並重新計分')
  const revealedB = await waitHost('prediction corrected to B', s =>
    s.primaryActivity?.correctOptionId === optB.id && s.primaryActivity?.status === 'revealed')
  check('correction(B) re-scores A=0 B=10 correctCount=1',
    revealedB.primaryActivity.correctCount === 1
    && scoreOf(revealedB, audA.participantId) === 0
    && scoreOf(revealedB, audB.participantId) === 10,
    JSON.stringify(revealedB.leaderboard))
  await obs.waitSnapshot('OBS sees correction B', s => s.primaryActivity?.correctOptionId === optB.id)
  await audA.waitSnapshot('A sees correction B', s => s.primaryActivity?.correctOptionId === optB.id)
  check('audience + OBS received corrected result via snapshot', true)
  await clickButtonByText('結束目前題目')
  await waitHost('prediction ended', s => s.primaryActivity?.status === 'ended')

  // ---------- 2. word-cloud removal ----------
  await clickInModuleEntry('文字雲')
  await browser.$('.create-form').waitForDisplayed({ timeout: 15000 })
  await setInputValue('.create-form input[type="text"]', '驗收文字雲')
  await clickButtonByText('建立活動')
  const wcDraft = await waitHost('word-cloud draft', s =>
    s.primaryActivity?.kind === 'word-cloud' && s.primaryActivity?.status === 'draft')
  const wc = wcDraft.primaryActivity
  await clickButtonByText('開始活動')
  await audA.waitSnapshot('A sees word cloud open', s => s.primaryActivity?.id === wc.id && s.primaryActivity?.status === 'open')
  sendAction(audA, wc.id, 'wc-a1', { kind: 'word_cloud_submit', text: '驗收詞雲甲' })
  sendAction(audB, wc.id, 'wc-b1', { kind: 'word_cloud_submit', text: '驗收詞雲乙' })
  const wcPending = await waitHost('word submissions pending', s =>
    (s.primaryActivity?.wordCloudSubmissions ?? []).length === 2)
  check('both words pending moderation (host-only)', wcPending.primaryActivity.wordCloudSubmissions.every(x => x.status === 'pending'))
  check('pending words leak nowhere public (audience/OBS raw frames)',
    !audA.rawText().includes('驗收詞雲甲') && !audB.rawText().includes('驗收詞雲乙')
    && !obs.rawText().includes('驗收詞雲甲') && !obs.rawText().includes('驗收詞雲乙'))
  await rowButton('驗收詞雲甲', '通過')
  const wcApproved = await waitHost('word approved', s =>
    (s.primaryActivity?.wordCloudEntries ?? []).some(e => e.text === '驗收詞雲甲' && e.count === 1))
  const revApproved = wcApproved.revision
  await audA.waitSnapshot('A sees approved word', s =>
    (s.primaryActivity?.wordCloudEntries ?? []).some(e => e.text === '驗收詞雲甲'))
  await obs.waitSnapshot('OBS sees approved word', s =>
    (s.primaryActivity?.wordCloudEntries ?? []).some(e => e.text === '驗收詞雲甲'))
  check('approved word public on host/audience/OBS', true)
  check('still-pending word stays hidden after approving the other',
    !audA.rawText().includes('驗收詞雲乙') && !obs.rawText().includes('驗收詞雲乙'))
  await rowButton('驗收詞雲甲', '移除')
  await waitHost('word removed host-side', s => {
    const a = s.primaryActivity
    return !(a?.wordCloudEntries ?? []).some(e => e.text === '驗收詞雲甲')
      && !(a?.wordCloudSubmissions ?? []).some(x => x.text === '驗收詞雲甲')
  })
  const audAfterRemove = await audA.waitSnapshot('A sees removal', s =>
    s.revision > revApproved
    && !(s.primaryActivity?.wordCloudEntries ?? []).some(e => e.text === '驗收詞雲甲'))
  await obs.waitSnapshot('OBS sees removal', s =>
    s.revision > revApproved
    && !(s.primaryActivity?.wordCloudEntries ?? []).some(e => e.text === '驗收詞雲甲'))
  check('removed word gone from host/audience/OBS snapshots',
    audAfterRemove.revision > revApproved)
  check('removed word row gone from host UI', !(await browser.execute(() =>
    [...document.querySelectorAll('.moderation-text')].some(el => (el.textContent || '').includes('驗收詞雲甲')))))
  await clickButtonByText('結束目前題目')
  await waitHost('word cloud ended', s => s.primaryActivity?.status === 'ended')

  // ---------- 3. block / unblock participant (Q&A) ----------
  await clickInModuleEntry('Q&A 提問')
  await browser.$('.create-form').waitForDisplayed({ timeout: 15000 })
  await setInputValue('.create-form input[type="text"]', '驗收Q&A')
  await clickButtonByText('建立活動')
  const qaDraft = await waitHost('qa draft', s =>
    s.primaryActivity?.kind === 'qa' && s.primaryActivity?.status === 'draft')
  const qa = qaDraft.primaryActivity
  await clickButtonByText('開始活動')
  await audA.waitSnapshot('A sees QA open', s => s.primaryActivity?.id === qa.id && s.primaryActivity?.status === 'open')
  sendAction(audA, qa.id, 'qa-a1', { kind: 'qa_ask', text: '驗收問題甲' })
  await waitHost('QA question pending', s =>
    (s.primaryActivity?.qaQuestions ?? []).some(q => q.text === '驗收問題甲' && q.participantId === audA.participantId))
  await rowButton('驗收問題甲', '通過')
  const qaApprovedSnap = await audB.waitSnapshot('B sees approved QA publicly', s =>
    (s.primaryActivity?.qaQuestions ?? []).some(q => q.text === '驗收問題甲'))
  const pubQ = qaApprovedSnap.primaryActivity.qaQuestions.find(q => q.text === '驗收問題甲')
  check('public QA carries no author identity', !!pubQ && !('participantId' in pubQ) && !('nickname' in pubQ))
  await rowButton('驗收問題甲', '封鎖提問者')
  const blockedSnap = await waitHost('A blocked host-side', s =>
    (s.blockedParticipantIds ?? []).includes(audA.participantId))
  check('host snapshot lists blocked participant', (blockedSnap.blockedParticipantIds ?? []).includes(audA.participantId))
  check('host UI offers unblock after block', await browser.execute(() =>
    [...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '解除封鎖提問者')))
  sendAction(audA, qa.id, 'qa-a2', { kind: 'qa_ask', text: '驗收被封鎖問題' })
  const rejected = await audA.waitFrame('blocked submit rejected', f => {
    const m = innerOf(f)
    return m?.type === 'rejected' && m?.requestId === 'qa-a2'
  })
  check('blocked participant submit rejected with participant_blocked', innerOf(rejected).code === 'participant_blocked', innerOf(rejected).code)
  const afterBlock = await hostSnapshot()
  check('blocked text never entered host QA list',
    !(afterBlock.primaryActivity?.qaQuestions ?? []).some(q => q.text === '驗收被封鎖問題'))
  sendAction(audB, qa.id, 'qa-b1', { kind: 'qa_ask', text: '驗收問題乙' })
  await waitHost('B still able to ask while A blocked', s =>
    (s.primaryActivity?.qaQuestions ?? []).some(q => q.text === '驗收問題乙' && q.participantId === audB.participantId))
  check('other participant unaffected by block', true)
  const audLatest = audB.latestSnapshot()
  check('audience snapshot never carries blocked list',
    !audLatest || !('blockedParticipantIds' in audLatest) || (audLatest.blockedParticipantIds ?? []).length === 0)
  await rowButton('驗收問題甲', '解除封鎖提問者')
  await waitHost('A unblocked host-side', s => !(s.blockedParticipantIds ?? []).includes(audA.participantId))
  check('unblock clears host blocked list', true)
  // The blocked qa-a2 is a real submission attempt and is counted by
  // relay rate limiting; a back-to-back post-unblock ask can therefore
  // receive a truthful rate_limited rejection. Wait out the relay rate
  // window, then retry so we verify the real property: unblock restores
  // acceptance (not permanent participant_blocked). Non-rate-limit
  // rejections fail fast.
  let unblockAccepted = false
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await sleep(attempt === 1 ? 5500 : 2500)
    const reqId = `qa-a3-${attempt}`
    sendAction(audA, qa.id, reqId, { kind: 'qa_ask', text: '驗收解除後問題' })
    const result = await waitUntil(`A unblock submit accepted (${reqId})`, async () => {
      const rej = audA.frames.find(f => {
        const m = innerOf(f)
        return m?.type === 'rejected' && m?.requestId === reqId
      })
      if (rej) return { rejected: innerOf(rej) }
      const s = await hostSnapshot()
      if (s && (s.primaryActivity?.qaQuestions ?? []).some(q => q.text === '驗收解除後問題' && q.participantId === audA.participantId)) {
        return { accepted: true }
      }
      return null
    }, 15000, 250)
    if (result.accepted) { unblockAccepted = true; break }
    if (result.rejected.code !== 'rate_limited') {
      check('unblocked participant submit accepted again', false, `rejected:${result.rejected.code}`)
      unblockAccepted = false
      break
    }
    console.log(`[diag] post-unblock ${reqId} rate_limited (attempt ${attempt}); retrying after backoff`)
  }
  check('unblocked participant submit accepted again', unblockAccepted)
  check('no page errors recorded across journey',
    (await browser.execute(() => window.__e2eErrors || [])).length === 0)
  await clickButtonByText('結束目前題目')
} catch (err) {
  console.error(`INTERACTION-WEBVIEW2 ERROR: ${err.stack || err}`)
  if (browser) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const shot = path.join(here, 'artifacts', `interaction-webview2-failure-${stamp}.png`)
      fs.mkdirSync(path.dirname(shot), { recursive: true })
      await browser.saveScreenshot(shot)
      console.error(`[interaction-webview2] failure screenshot: ${shot}`)
    } catch { /* best effort */ }
    try {
      console.log(`[interaction-webview2] page errors: ${JSON.stringify(await browser.execute(() => window.__e2eErrors || []))}`)
    } catch { /* ignore */ }
  }
  check('interaction WebView2 journey completed without exception', false, String(err.message || err))
} finally {
  for (const c of clients) { try { c.ws?.terminate() } catch { /* ignore */ } }
  if (browser) {
    await browser.deleteSession().catch(() => {})
    browser = null
  }
  for (const child of [...children]) await killChild(child)
  if (dataDir) {
    try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  const failed = results.filter(r => !r.ok)
  console.log(`\n=== ${results.length - failed.length}/${results.length} checks passed ===`)
  process.exit(failed.length ? 1 : 0)
}
