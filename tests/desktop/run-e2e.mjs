// Real Tauri desktop E2E (Windows): WebdriverIO `remote()` driving the
// official cargo `tauri-driver` + Microsoft Edge WebDriver against the
// compiled release app, with two local fi-relay processes.
//
// Why not @wdio/tauri-service's runner? We evaluated it first (it is the
// documented path), but its per-command JS injection (console wrapping,
// plugin probes, window-focus executes before every command) made each
// WebDriver command take seconds and eventually killed the WebView2
// renderer session ("Unable to receive message from renderer",
// invalid session id) on this app. Driving tauri-driver directly via
// WebdriverIO remote() is the other official route (Tauri's own
// WebdriverIO example) and the same journey runs in seconds stably.
// No WebDriver plugin is added to the shipped app either way.
//
// Isolation: FI_USER_DATA_DIR is a fresh temp dir per run, relays are
// local-only on dedicated test ports with random per-run secrets, and
// the mode is switched to vps-relay before starting the service so CI
// never creates a real Cloudflare Quick Tunnel or talks to production
// relays. Exit 0 = all checks passed.
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { remote } from 'webdriverio'
import WebSocket from 'ws'
import { redact } from './redact.mjs'
import { isTauriFrontendUrl } from './webview-url.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../..')
const exe = process.platform === 'win32' ? '.exe' : ''
const APP_BINARY = process.env.FAN_E2E_APP_BIN
  || path.join(root, 'target/release', `fan-interactify-desktop${exe}`)
const RELAY_BIN = process.env.FAN_E2E_RELAY_BIN
  || path.join(root, 'target/release', `fi-relay${exe}`)
const PORT_A = Number(process.env.FAN_E2E_RELAY_PORT_A || 18787)
const PORT_B = Number(process.env.FAN_E2E_RELAY_PORT_B || 18788)
const DRIVER_PORT = Number(process.env.FAN_E2E_DRIVER_PORT || 4444)
const KEEP_DATA = process.env.FAN_E2E_KEEP_DATA === '1'

// ---------- failure artifacts (created before anything can fail) ----------
// Session creation failing before `remote()` resolves leaves no browser
// handle and no screenshot, so the artifact directory + driver/app logs
// are set up first thing: a CI run that dies at session creation (the
// WebView2 DevToolsActivePort failure) must still upload evidence.
const ARTIFACTS_DIR = path.join(here, 'artifacts')
fs.mkdirSync(ARTIFACTS_DIR, { recursive: true })
const DRIVER_LOG = path.join(ARTIFACTS_DIR, 'tauri-driver.log')
const APP_LOG = path.join(ARTIFACTS_DIR, 'app.log')

// Secret stripping for artifacts lives in ./redact.mjs (unit-tested in
// redact.test.mjs): env secret values, JSON hostToken/joinToken fields and
// t/token/credential URL params are all masked before anything is written.
function appendArtifact(file, text) {
  try { fs.appendFileSync(file, redact(text)) } catch { /* best effort */ }
}
const driverLogLines = []
function driverLog(chunk, isStderr) {
  const text = chunk.toString()
  appendArtifact(DRIVER_LOG, text)
  for (const line of text.split(/\r?\n/)) {
    if (line) driverLogLines.push(line)
  }
  if (driverLogLines.length > 400) driverLogLines.splice(0, driverLogLines.length - 400)
  process[isStderr ? 'stderr' : 'stdout'].write(`[tauri-driver] ${text}`)
}

function envPresence(name) {
  const v = process.env[name]
  return v === undefined ? 'absent' : (v.trim() ? `present (${v.length} chars)` : 'present (blank)')
}

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` -- ${detail}` : ''}`)
  if (!ok) throw new Error(`${name}${detail ? `: ${detail}` : ''}`)
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function waitUntil(label, fn, timeoutMs = 30000, stepMs = 250) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      last = await fn()
      if (last) return last
    } catch { /* keep polling */ }
    await sleep(stepMs)
  }
  throw new Error(`timeout waiting for: ${label}`)
}

function portFree(port) {
  return new Promise(resolve => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)))
  })
}

async function portListening(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(800),
    })
    return res.ok
  } catch {
    return false
  }
}

async function waitPort(port, listening, timeoutMs = 20000) {
  await waitUntil(`port ${port} listening=${listening}`, async () => (await portListening(port)) === listening, timeoutMs)
}

// ---------- driver provisioning (tauri-driver + msedgedriver) ----------

function findOnPath(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const d of dirs) {
    const p = path.join(d, name)
    if (fs.existsSync(p)) return p
  }
  return null
}

function ensureTauriDriver() {
  const cargoBin = path.join(os.homedir(), '.cargo', 'bin')
  const candidates = [
    findOnPath(`tauri-driver${exe}`),
    path.join(cargoBin, `tauri-driver${exe}`),
  ].filter(Boolean)
  for (const c of candidates) if (fs.existsSync(c)) return c
  const cargo = findOnPath(`cargo${exe}`) || path.join(cargoBin, `cargo${exe}`)
  if (!fs.existsSync(cargo)) {
    throw new Error('tauri-driver not found and cargo not found; install Rust or `cargo install tauri-driver --locked`')
  }
  console.log('[desktop-e2e] installing tauri-driver via cargo (first run only)...')
  const r = spawnSync(cargo, ['install', 'tauri-driver', '--locked'], { stdio: 'inherit' })
  if (r.status !== 0) throw new Error('cargo install tauri-driver failed')
  return path.join(cargoBin, `tauri-driver${exe}`)
}

function webview2Version() {
  // EdgeDriver must match the WebView2 *runtime* version, which can lag
  // the Edge browser binary version.
  const key = 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  const r = spawnSync('powershell', [
    '-NoProfile', '-Command',
    `(Get-ItemProperty '${key}' -ErrorAction SilentlyContinue).pv`,
  ], { encoding: 'utf8' })
  const v = (r.stdout || '').trim()
  return v || null
}

function edgeVersion() {
  return webview2Version() || (() => {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(p => fs.existsSync(p))
  for (const p of candidates) {
    const r = spawnSync('powershell', [
      '-NoProfile', '-Command',
      `(Get-Item '${p.replace(/'/g, "''")}').VersionInfo.FileVersion`,
    ], { encoding: 'utf8' })
    const v = (r.stdout || '').trim()
    if (v) return v
  }
  return null
  })()
}

function exeVersion(p) {
  const r = spawnSync('powershell', [
    '-NoProfile', '-Command',
    `(Get-Item '${p.replace(/'/g, "''")}').VersionInfo.FileVersion`,
  ], { encoding: 'utf8' })
  return (r.stdout || '').trim() || null
}

function tauriDriverVersion() {
  // tauri-driver has no --version flag; `cargo install --list` records it.
  const cargo = findOnPath(`cargo${exe}`) || path.join(os.homedir(), '.cargo', 'bin', `cargo${exe}`)
  if (fs.existsSync(cargo)) {
    const r = spawnSync(cargo, ['install', '--list'], { encoding: 'utf8' })
    const m = (r.stdout || '').split(/\r?\n/).find(l => l.startsWith('tauri-driver '))
    if (m) return m.trim()
  }
  return 'unknown (no --version flag; see path in environment.json)'
}

async function driverListening() {
  try {
    const res = await fetch(`http://127.0.0.1:${DRIVER_PORT}/status`, {
      signal: AbortSignal.timeout(800),
    })
    res.body?.cancel()
    return true
  } catch {
    return false
  }
}

function appProcessIds() {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve(null)
    const ps = spawn('powershell', ['-NoProfile', '-Command',
      '(Get-Process fan-interactify-desktop -ErrorAction SilentlyContinue).Id -join \',\''])
    let out = ''
    ps.stdout.on('data', d => { out += d })
    ps.on('close', () => {
      const ids = out.trim().split(',').map(s => Number.parseInt(s, 10)).filter(Number.isInteger)
      resolve(ids)
    })
    ps.on('error', () => resolve(null))
  })
}

// Environment snapshot for artifacts/environment.json. Versions + paths +
// presence flags only — never secret values (see redact()).
function collectEnvironmentDiagnostics({ tauriDriverPath, edgeDriverPath } = {}) {
  const driverPath = edgeDriverPath ? path.join(edgeDriverPath, `msedgedriver${exe}`) : null
  return {
    collectedAt: new Date().toISOString(),
    os: {
      platform: os.platform(), release: os.release(), arch: os.arch(),
      hostname: os.hostname(),
      runnerOs: process.env.RUNNER_OS || null,
      runnerName: process.env.RUNNER_NAME || null,
      imageOs: process.env.ImageOS || null,
    },
    node: process.version,
    webview2RuntimeVersion: webview2Version(),
    msedgedriver: driverPath
      ? { path: driverPath, version: exeVersion(driverPath) }
      : null,
    tauriDriver: tauriDriverPath
      ? { path: tauriDriverPath, version: tauriDriverVersion() }
      : null,
    appBinary: { path: APP_BINARY, exists: fs.existsSync(APP_BINARY) },
    relayBinary: { path: RELAY_BIN, exists: fs.existsSync(RELAY_BIN) },
    // Presence in the HARNESS environment only. msedgedriver sets the real
    // values on the app child process; the app-side presence is recorded
    // by the desktop-e2e build in artifacts/app.log.
    harnessWebview2Env: {
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: envPresence('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'),
      WEBVIEW2_USER_DATA_FOLDER: envPresence('WEBVIEW2_USER_DATA_FOLDER'),
    },
    driverPort: DRIVER_PORT,
    appLogRequested: APP_LOG,
  }
}
function writeEnvironmentDiagnostics(paths = {}) {
  try {
    const file = path.join(ARTIFACTS_DIR, 'environment.json')
    fs.writeFileSync(file, JSON.stringify(collectEnvironmentDiagnostics(paths), null, 2) + '\n')
  } catch { /* best effort */ }
}

async function ensureMsEdgeDriver() {
  // EdgeDriver must match the WebView2 runtime major version, which can
  // lag the Edge browser binary (and vice versa). Prefer a driver whose
  // version matches the runtime; otherwise download the exact match.
  const version = edgeVersion()
  const cacheBase = path.join(os.tmpdir(), 'msedgedriver')
  if (version) {
    const cached = path.join(cacheBase, version, `msedgedriver${exe}`)
    if (fs.existsSync(cached)) return path.dirname(cached)
  }
  const candidates = [
    findOnPath(`msedgedriver${exe}`),
    findOnPath('msedgedriver.exe'),
    path.join(os.homedir(), '.cargo', 'bin', `msedgedriver${exe}`),
  ].filter(Boolean)
  const wantMajor = version ? version.split('.')[0] : null
  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue
    if (!wantMajor || exeVersion(cand)?.split('.')[0] === wantMajor) {
      return path.dirname(cand)
    }
    console.log(`[desktop-e2e] ignoring ${cand} (version mismatch vs WebView2 ${version})`)
  }
  if (version) {
    const zip = path.join(cacheBase, `edgedriver-${version}.zip`)
    fs.mkdirSync(cacheBase, { recursive: true })
    console.log(`[desktop-e2e] downloading msedgedriver ${version}...`)
    let res = null
    let lastErr = null
    for (const host of ['msedgedriver.microsoft.com', 'msedgedriver.azureedge.net']) {
      try {
        res = await fetch(`https://${host}/${version}/edgedriver_win64.zip`)
        if (res.ok) break
        lastErr = new Error(`${host}: ${res.status}`)
        res = null
      } catch (e) {
        lastErr = e
      }
    }
    if (!res) throw new Error(`msedgedriver download failed: ${lastErr?.message || 'unknown'}`)
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()))
    const dest = path.join(cacheBase, version)
    const r = spawnSync('powershell', [
      '-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`,
    ], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`Expand-Archive failed: ${r.stderr || r.stdout}`)
    return dest
  }
  // Fall back to the newest previously downloaded cache entry.
  if (fs.existsSync(cacheBase)) {
    const dirs = fs.readdirSync(cacheBase)
      .map(d => path.join(cacheBase, d))
      .filter(d => fs.existsSync(path.join(d, `msedgedriver${exe}`)))
      .sort()
    if (dirs.length) return dirs[dirs.length - 1]
  }
  throw new Error('msedgedriver not found and Edge version could not be read')
}

// ---------- relays ----------

const children = new Set()
async function killChild(child) {
  if (!child || child.exitCode !== null) return
  children.delete(child)
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      child.kill('SIGKILL')
    }
  } catch { /* already gone */ }
  await waitUntil('process exit', () => child.exitCode !== null, 10000, 100).catch(() => {})
}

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
      // The journey creates several sessions per run (restart/stop/P2P);
      // production defaults (3 active sessions per IP) would 429 it.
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

// ---------- main ----------

let browser = null
let driverProc = null
let dataDir = null
let audienceWs = null

async function textOf(selector) {
  const el = await browser.$(selector)
  if (!await el.isExisting()) return ''
  return el.getText()
}

async function navigate(label) {
  const btn = await browser.$(`//button[normalize-space()='${label}']`)
  await btn.waitForDisplayed({ timeout: 15000 })
  await btn.click()
}

async function waitForText(selector, needle, timeout = 30000) {
  await browser.waitUntil(async () => {
    try {
      return (await textOf(selector)).includes(needle)
    } catch {
      return false
    }
  }, { timeout, timeoutMsg: `expected ${selector} to contain ${JSON.stringify(needle)}`, interval: 250 })
}

// The tunnel-mode select is disabled while store.busy / servicePending
// (e.g. a service stop still unwinding in the frontend). EdgeDriver's
// selectOption on a disabled select (or disabled option) is a silent
// no-op: no throw, no change event, no IPC — the DOM value just stays on
// the old mode, which is exactly how stage 7b used to fail. Wait for the
// control to be genuinely operable before selecting, then verify the
// backend-persisted setting via get_settings IPC, not only the DOM
// value (Svelte can snap the DOM back to the old mode while busy).
async function waitTunnelSelectEnabled(selectEl, value) {
  await browser.waitUntil(async () => {
    try {
      if (!(await selectEl.isEnabled())) return false
      return await browser.execute(v => {
        const opt = document.querySelector(`.tunnel-mode-select option[value="${v}"]`)
        return !!opt && !opt.disabled
      }, value)
    } catch {
      return false
    }
  }, { timeout: 15000, timeoutMsg: `tunnel mode select enabled for ${value}`, interval: 250 })
}

async function backendTunnelMode() {
  try {
    return await browser.executeAsync(async done => {
      try {
        done((await window.__TAURI_INTERNALS__.invoke('get_settings')).tunnelMode)
      } catch {
        done(null)
      }
    })
  } catch {
    return null
  }
}

async function waitTunnelModePersisted(selectEl, value) {
  await browser.waitUntil(async () => {
    try {
      return (await selectEl.getValue()) === value && (await backendTunnelMode()) === value
    } catch {
      return false
    }
  }, { timeout: 15000, timeoutMsg: `tunnel mode persisted as ${value}`, interval: 250 })
}

async function installErrorCollector() {
  await browser.execute(() => {
    window.__e2eErrors = []
    window.addEventListener('error', e => window.__e2eErrors.push(String(e.message || e.error || 'error')))
    window.addEventListener('unhandledrejection', e => window.__e2eErrors.push(`unhandledrejection: ${e.reason}`))
  })
}

async function newSession() {
  // One bounded retry (30 s) instead of WebdriverIO's default 3x60s: a
  // dead DevToolsActivePort handoff fails deterministically per attempt,
  // so long retries only burn CI minutes. Driver readiness is already
  // awaited via /status before the first attempt; genuine startup jitter
  // is covered by the single retry.
  return remote({
    hostname: '127.0.0.1',
    port: DRIVER_PORT,
    logLevel: 'warn',
    capabilities: { 'tauri:options': { application: APP_BINARY } },
    connectionRetryTimeout: 30000,
    connectionRetryCount: 1,
  })
}

// ---------- webview readiness ----------
//
// A freshly created WebDriver session can report the initial about:blank
// target while the Tauri webview is still navigating to the embedded
// frontend, so the first getUrl() read is NOT a verdict. Poll (bounded,
// 30 s) until the page itself reports the expected Tauri frontend origin
// AND the home page's required DOM (.home-title) exists and is visible.
// WebDriver's getUrl() and the page's location.href/document.URL are
// recorded every poll: if they disagree (driver still on the initial
// target while the page has navigated), the page URL + DOM are the
// trusted evidence — but the origin check itself is never relaxed to
// accept about:blank. Every poll lands in artifacts/webview-readiness.json
// so a timeout leaves a full URL/DOM timeline for diagnosis.
const READINESS_TIMEOUT_MS = 30000
const readinessTimeline = []

// isTauriFrontendUrl lives in ./webview-url.mjs: parsed URL + exact
// hostname check (unit-tested there), never a loose prefix match.

async function probeWebView() {
  const probe = {
    at: new Date().toISOString(),
    webdriverUrl: null,
    href: null,
    documentUrl: null,
    readyState: null,
    title: null,
    homeTitleExists: false,
    homeTitleVisible: false,
    error: null,
  }
  try {
    probe.webdriverUrl = await browser.getUrl()
  } catch (e) {
    probe.error = `getUrl: ${String(e.message || e).slice(0, 200)}`
  }
  try {
    const page = await browser.execute(() => {
      const el = document.querySelector('.home-title')
      const visible = !!el
        && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)
      return {
        href: window.location.href,
        documentUrl: document.URL,
        readyState: document.readyState,
        title: document.title,
        homeTitleExists: !!el,
        homeTitleVisible: visible,
      }
    })
    Object.assign(probe, page)
  } catch (e) {
    probe.pageError = String(e.message || e).slice(0, 300)
  }
  return probe
}

function probeReady(p) {
  return (isTauriFrontendUrl(p.href) || isTauriFrontendUrl(p.documentUrl))
    && (p.readyState === 'interactive' || p.readyState === 'complete')
    && p.homeTitleExists
    && p.homeTitleVisible
}

function persistReadinessTimeline() {
  try {
    const payload = JSON.stringify({
      timeoutMs: READINESS_TIMEOUT_MS,
      polls: readinessTimeline.length,
      timeline: readinessTimeline,
    }, null, 2) + '\n'
    fs.writeFileSync(path.join(ARTIFACTS_DIR, 'webview-readiness.json'), redact(payload))
  } catch { /* best effort */ }
}

async function waitForWebViewReady(label) {
  const deadline = Date.now() + READINESS_TIMEOUT_MS
  let last = null
  while (Date.now() < deadline) {
    last = await probeWebView()
    readinessTimeline.push({
      at: last.at,
      webdriverUrl: last.webdriverUrl,
      href: last.href,
      documentUrl: last.documentUrl,
      readyState: last.readyState,
      title: last.title,
      homeTitleExists: last.homeTitleExists,
      homeTitleVisible: last.homeTitleVisible,
      error: last.error || last.pageError || null,
    })
    if (probeReady(last)) {
      persistReadinessTimeline()
      return last
    }
    await sleep(250)
  }
  persistReadinessTimeline()
  const err = new Error(
    `webview readiness timeout (${label}) after ${READINESS_TIMEOUT_MS}ms; `
    + `last probe=${redact(JSON.stringify(last))}`,
  )
  err.readinessProbe = last
  throw err
}

function appProcessCount() {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve(null)
    const ps = spawn('powershell', ['-NoProfile', '-Command',
      '(Get-Process fan-interactify-desktop -ErrorAction SilentlyContinue | Measure-Object).Count'])
    let out = ''
    ps.stdout.on('data', d => { out += d })
    ps.on('close', () => resolve(Number.parseInt(out.trim(), 10) || 0))
    ps.on('error', () => resolve(null))
  })
}

try {
  if (process.platform !== 'win32') {
    throw new Error('desktop E2E currently supports Windows only (tauri-driver + Edge WebDriver)')
  }
  if (!fs.existsSync(APP_BINARY)) {
    throw new Error(
      `Tauri app binary not found: ${APP_BINARY}\n`
      + 'Build it first through the Tauri CLI (a plain cargo build loads the Vite dev URL):\n'
      + '  cd desktop && npm run tauri build -- --no-bundle\n'
      + 'or set FAN_E2E_APP_BIN.',
    )
  }
  if (!fs.existsSync(RELAY_BIN)) {
    throw new Error(`fi-relay binary not found: ${RELAY_BIN} (cargo build --release -p fi-relay --locked, or set FAN_E2E_RELAY_BIN)`)
  }
  for (const port of [PORT_A, PORT_B, DRIVER_PORT]) {
    if (!(await portFree(port))) throw new Error(`port ${port} already in use -- aborting`)
  }

  process.env.FAN_E2E_INTERNAL_SECRET = crypto.randomBytes(24).toString('hex')
  process.env.FAN_E2E_CREDENTIAL_SECRET = crypto.randomBytes(24).toString('hex')
  dataDir = process.env.FI_USER_DATA_DIR
    || fs.mkdtempSync(path.join(os.tmpdir(), 'fan-desktop-e2e-'))
  fs.mkdirSync(dataDir, { recursive: true })
  const relayUrls = `http://127.0.0.1:${PORT_A},http://127.0.0.1:${PORT_B}`

  spawnRelay(PORT_A, 'node-1', PORT_B)
  spawnRelay(PORT_B, 'node-2', PORT_A)
  for (const port of [PORT_A, PORT_B]) {
    await waitUntil(`relay health ${port}`, async () => {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      return res.ok && (await res.json()).ok === true
    }, 30000)
  }
  console.log(`[desktop-e2e] app=${APP_BINARY} dataDir=${dataDir} relays=${relayUrls}`)

  const tauriDriver = ensureTauriDriver()
  const edgeDir = await ensureMsEdgeDriver()
  const driverEnv = {
    ...process.env,
    PATH: `${edgeDir};${path.join(os.homedir(), '.cargo', 'bin')};${process.env.PATH || ''}`,
    FI_USER_DATA_DIR: dataDir,
    FAN_INTERACTIFY_RELAY_URLS: relayUrls,
    FAN_INTERACTIFY_RELAY_HOST_KEY: '',
    FAN_INTERACTIFY_BOOTSTRAP_URL: '',
    // desktop-e2e builds append startup milestones/panics here (the app
    // is a GUI-subsystem exe; its stderr is unreachable under the driver).
    FAN_E2E_APP_LOG: APP_LOG,
  }
  // The app inherits the driver's environment, so the per-run secrets and
  // relay override must not leak the developer's real env into the app.
  delete driverEnv.FAN_E2E_INTERNAL_SECRET
  delete driverEnv.FAN_E2E_CREDENTIAL_SECRET
  driverProc = spawn(tauriDriver, [], { env: driverEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  driverProc.stderr.on('data', d => driverLog(d, true))
  driverProc.stdout.on('data', d => driverLog(d, false))
  driverProc.on('error', err => driverLog(`spawn error: ${err.stack || err}\n`, true))
  writeEnvironmentDiagnostics({ tauriDriverPath: tauriDriver, edgeDriverPath: edgeDir })
  children.add(driverProc)
  await waitUntil('tauri-driver listening', async () => new Promise(resolve => {
    const req = http.get(`http://127.0.0.1:${DRIVER_PORT}/status`, res => {
      res.resume()
      resolve(true)
    })
    req.on('error', () => resolve(false))
  }), 30000)

  // ---- 1. launch ----
  browser = await newSession()
  // The session resolves before the webview finishes navigating (the
  // first getUrl() can still be about:blank), so wait for real readiness
  // — page origin + loaded home DOM — instead of judging the first read.
  const readyProbe = await waitForWebViewReady('initial launch')
  check(
    'app webview loads embedded frontend (tauri.localhost)',
    isTauriFrontendUrl(readyProbe.href) || isTauriFrontendUrl(readyProbe.documentUrl),
    `location.href=${readyProbe.href} document.URL=${readyProbe.documentUrl} `
    + `webdriverUrl=${readyProbe.webdriverUrl} readyState=${readyProbe.readyState}`,
  )
  if (!isTauriFrontendUrl(readyProbe.webdriverUrl)) {
    console.log(
      `[desktop-e2e] note: WebDriver getUrl()=${readyProbe.webdriverUrl} differs from `
      + `page location.href=${readyProbe.href}; trusting page URL + DOM `
      + '(full poll timeline in artifacts/webview-readiness.json)',
    )
  }
  await installErrorCollector()
  const title = await browser.$('.home-title')
  await title.waitForDisplayed({ timeout: 30000 })
  check('home title shown', (await title.getText()).includes('讓觀眾的應援'))
  await waitForText('.home-footer', '2.0.0', 15000)
  check('version 2.0.0 shown in footer', true)
  check('no browser-preview banner', !(await browser.$('.browser-banner').isExisting()))
  check('no page errors recorded', (await browser.execute(() => window.__e2eErrors || [])).length === 0)

  // ---- 2. navigation ----
  await navigate('設定')
  await browser.$('.settings-page').waitForDisplayed({ timeout: 15000 })
  check('settings page', (await browser.$('.settings-page h1').getText()).includes('設定'))
  await navigate('螢光棒自訂')
  await browser.$('.waving-page').waitForDisplayed({ timeout: 15000 })
  check('waving page', true)
  await navigate('首頁')
  await browser.$('.home-title').waitForDisplayed({ timeout: 15000 })
  await navigate('設定')
  await browser.$('.settings-page').waitForDisplayed({ timeout: 15000 })
  check('navigation round-trip', true)

  // ---- 3. P2P honesty + mode select ----
  const select = await browser.$('.tunnel-mode-select')
  await select.waitForDisplayed({ timeout: 15000 })
  const options = await browser.$$('.tunnel-mode-select option')
  const byValue = {}
  for (const opt of options) byValue[await opt.getAttribute('value')] = opt
  check('P2P option present and enabled', !!byValue['vps-p2p'] && (await byValue['vps-p2p'].isEnabled()))
  check('P2P option labelled with 500 cap', (await byValue['vps-p2p'].getText()).includes('500'))
  check('vps-relay option enabled (local relays configured)', await byValue['vps-relay'].isEnabled())
  await waitTunnelSelectEnabled(select, 'vps-relay')
  await select.selectByAttribute('value', 'vps-relay')
  await waitTunnelModePersisted(select, 'vps-relay')
  check('vps-relay selected and persisted', true)
  check('mode hint makes no WebRTC-direct claim', !(await textOf('#tunnel-mode-hint')).includes('WebRTC 連線（PeerConnection）'))

  // ---- 4. local service + VPS relay session ----
  const startBtn = await browser.$("//button[normalize-space()='啟動服務']")
  await startBtn.waitForDisplayed({ timeout: 15000 })
  await startBtn.click()
  try {
    await waitForText('.status-line', '已連線', 60000)
  } catch (e) {
    const diag = {}
    try { diag.localState = await (await fetch('http://127.0.0.1:3002/api/state')).json() } catch (err) { diag.localStateError = String(err) }
    for (const port of [PORT_A, PORT_B]) {
      try { diag[`relay${port}`] = await (await fetch(`http://127.0.0.1:${port}/health`)).json() } catch (err) { diag[`relay${port}`] = String(err) }
    }
    diag.appProcs = await appProcessCount()
    try { diag.pageErrors = await browser.execute(() => window.__e2eErrors || []) } catch { /* ignore */ }
    try {
      diag.backendState = await browser.executeAsync(async done => {
        try {
          const s = await window.__TAURI_INTERNALS__.invoke('get_state')
          done(s)
        } catch (e) {
          done({ error: String(e) })
        }
      })
    } catch (e) {
      diag.backendStateError = String(e)
    }
    console.log(`[desktop-e2e] stage4 diagnostics: ${JSON.stringify(diag).slice(0, 3000)}`)
    throw e
  }
  const qr = await browser.$('img[alt="觀眾連線 QR Code"]')
  await qr.waitForDisplayed({ timeout: 30000 })
  check('QR code displayed', true)
  await waitPort(3001, true)
  await waitPort(3002, true)
  check('3001 health', (await (await fetch('http://127.0.0.1:3001/health')).json()).ok === true)
  check('3002 health', (await (await fetch('http://127.0.0.1:3002/health')).json()).service === 'fan-interactify-local')
  const audience = await fetch('http://127.0.0.1:3001/')
  check('audience page on 3001', audience.status === 200 && (await audience.text()).includes('<html'))
  for (const layer of ['sticks', 'qr']) {
    const page = await fetch(`http://127.0.0.1:3001/interactionPage/?layer=${layer}`)
    const body = await page.text()
    check(`OBS interactionPage layer=${layer} on 3001`, page.status === 200 && (body.includes('<html') || body.includes('layer')))
  }
  const qrSvg = await fetch('http://127.0.0.1:3002/qr.svg')
  check('qr.svg on 3002', qrSvg.status === 200 && (await qrSvg.text()).includes('<svg'))
  for (const port of [PORT_A, PORT_B]) {
    const res = await fetch(`http://127.0.0.1:${port}/health`)
    check(`local relay ${port} healthy`, res.ok && (await res.json()).ok === true)
  }

  // ---- 5. audience via relay + display sync ----
  const shareUrl = await textOf('.share-url')
  // The settings QR/share URL is the single audience entry: the
  // interaction page URL carries ?s=<session>&t=<token> (the legacy
  // stick-only /j/<session> form is still accepted for robustness).
  check('share URL present', shareUrl.includes('/j/') || shareUrl.includes('/interactive/?s='), shareUrl.slice(0, 80))
  const join = new URL(shareUrl)
  const sessionId = join.searchParams.get('s') || join.pathname.split('/').filter(Boolean).pop()
  const token = join.searchParams.get('t')
  const origin = join.origin
  const credRes = await fetch(`${origin}/v1/sessions/${sessionId}/connect?t=${encodeURIComponent(token)}`, { method: 'POST' })
  check('audience connect credential issued', credRes.status === 200)
  const cred = await credRes.json()
  const shardOrigin = cred.shardUrl ? new URL(cred.shardUrl).origin : origin
  const audienceMessages = []
  audienceWs = new WebSocket(
    `${shardOrigin.replace(/^http/, 'ws')}/signal?session=${sessionId}&role=client&v=1&cid=${cred.clientId}&credential=${encodeURIComponent(cred.credential)}`,
  )
  audienceWs.on('message', d => {
    try { audienceMessages.push(JSON.parse(d.toString())) } catch { /* ignore */ }
  })
  await new Promise((resolve, reject) => {
    audienceWs.once('open', resolve)
    audienceWs.once('error', reject)
  })
  audienceWs.send(JSON.stringify({ type: 'motion', gamma: 33, seq: 1, ts: Date.now() }))
  await waitForText('.status-devices', '1 位觀眾在線', 15000)
  check('audience motion reaches host device count', true)

  // Change one setting at a time and wait for that exact display frame to
  // arrive through the relay before the next gesture, so overlapping
  // saveSettings IPC calls cannot overwrite each other.
  const waitDisplay = async (label, predicate) => {
    try {
      await waitUntil(label, () => audienceMessages.some(m =>
        m.type === 'display' && m.display && predicate(m.display)), 20000)
    } catch (e) {
      console.log(`[desktop-e2e] display-wait diagnostics (${label}): messages=${JSON.stringify(audienceMessages.slice(-6))} port3001=${await portListening(3001)} appProcs=${await appProcessCount()}`)
      try { console.log(`[desktop-e2e] url=${await browser.getUrl()}`) } catch { /* session may be gone */ }
      throw e
    }
  }
  const setRange = async (id, value) => {
    await browser.execute((elementId, v) => {
      const el = document.getElementById(elementId)
      el.value = v
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }, id, value)
  }

  await navigate('螢光棒自訂')
  const swatch = await browser.$('button.swatch[aria-label="套用顏色 #d8b36a"]')
  await swatch.waitForDisplayed({ timeout: 15000 })
  await swatch.click()
  await waitDisplay('relay pushes color change to audience', d => d.color === '#d8b36a')
  check('waving color synced through relay', true)

  await setRange('waving-size', '1.4')
  await waitDisplay('relay pushes size change to audience', d =>
    d.color === '#d8b36a' && Math.abs(Number(d.size) - 1.4) < 1e-9)
  check('waving size synced through relay', true)

  await setRange('waving-swing', '0.6')
  await waitDisplay('relay pushes swing change to audience', d =>
    d.color === '#d8b36a' && Math.abs(Number(d.size) - 1.4) < 1e-9
    && Math.abs(Number(d.swingAmplitude) - 0.6) < 1e-9)
  check('waving swing synced through relay', true)
  check('display update pushed through relay to audience', true)

  // ---- 6. theme + persistence across a genuine app restart ----
  const themeBtn = await browser.$('button[aria-label^="切換為"]')
  await themeBtn.waitForDisplayed({ timeout: 15000 })
  await themeBtn.click()
  await browser.$('button[aria-label^="切換為"]').waitForDisplayed({ timeout: 15000 })
  const themeAfterToggle = await browser.execute(() => document.documentElement.dataset.theme)
  check('theme toggled', ['light', 'dark'].includes(themeAfterToggle), themeAfterToggle)

  await browser.deleteSession()
  browser = null
  await waitPort(3001, false)
  await waitUntil('app process exited on session delete', async () => (await appProcessCount()) === 0, 20000)
  check('app process gone after session delete (restart boundary)', true)

  browser = await newSession()
  await waitForWebViewReady('restart launch')
  await browser.$('.home-title').waitForDisplayed({ timeout: 60000 })
  await installErrorCollector()
  check('theme persists across restart', (await browser.execute(() => document.documentElement.dataset.theme)) === themeAfterToggle)
  await navigate('螢光棒自訂')
  check('waving color persists across restart', (await browser.execute(() => document.querySelector('.color-input')?.value)) === '#d8b36a')
  check('waving size persists across restart', (await textOf('label[for="waving-size"] .field-value')).includes('1.4'))
  check('waving swing persists across restart', (await textOf('label[for="waving-swing"] .field-value')).includes('60'))
  await navigate('設定')
  const select2 = await browser.$('.tunnel-mode-select')
  await select2.waitForDisplayed({ timeout: 15000 })
  check('tunnel mode persists across restart', (await select2.getValue()) === 'vps-relay')
  await waitPort(3001, false)
  check('fresh process does not auto-start service', true)

  // ---- 7. stop via UI releases ports ----
  const startBtn2 = await browser.$("//button[normalize-space()='啟動服務']")
  await startBtn2.waitForDisplayed({ timeout: 15000 })
  await startBtn2.click()
  await waitForText('.status-line', '已連線', 60000)
  await waitPort(3001, true)
  const stopBtn = await browser.$("//button[normalize-space()='停止服務']")
  await stopBtn.waitForDisplayed({ timeout: 15000 })
  await stopBtn.click()
  await waitForText('.connection-value', '互動服務未啟動', 30000)
  await waitPort(3001, false)
  await waitPort(3002, false)
  check('3001/3002 released after UI stop', true)
  check('QR gone after stop', !(await browser.$('img[alt="觀眾連線 QR Code"]').isExisting()))
  if (audienceWs) {
    audienceWs.terminate()
    audienceWs = null
  }

  // ---- 7b. P2P direct: real browser audience <-> host WebRTC answerer ----
  // The audience page (served by the local relay) negotiates with the
  // desktop host over a WebRTC DataChannel; motion must arrive via P2P,
  // not relay fallback. Uses Playwright Chromium with a touch context
  // (audience.js requires maxTouchPoints > 0, like a real phone).
  {
    const p2pSelect = await browser.$('.tunnel-mode-select')
    await waitTunnelSelectEnabled(p2pSelect, 'vps-p2p')
    await p2pSelect.selectByAttribute('value', 'vps-p2p')
    try {
      await waitTunnelModePersisted(p2pSelect, 'vps-p2p')
    } catch (e) {
      let diag = null
      try {
        diag = await browser.execute(() => {
          const el = document.querySelector('.tunnel-mode-select')
          const opt = document.querySelector('.tunnel-mode-select option[value="vps-p2p"]')
          return {
            domValue: el?.value ?? null,
            selectDisabled: el?.disabled ?? null,
            p2pOptionDisabled: opt?.disabled ?? null,
            errors: window.__e2eErrors || [],
          }
        })
      } catch { /* diagnostics best effort */ }
      console.log(`[desktop-e2e] 7b mode-persist diagnostics: ${JSON.stringify(diag)} backendTunnelMode=${await backendTunnelMode()}`)
      throw e
    }
    check('vps-p2p selected and persisted', true)
    const startBtnP2p = await browser.$("//button[normalize-space()='啟動服務']")
    await startBtnP2p.waitForDisplayed({ timeout: 15000 })
    await startBtnP2p.click()
    await waitForText('.status-line', '已連線', 60000)
    const p2pShareUrl = await textOf('.share-url')
    check('p2p share URL present', p2pShareUrl.includes('/j/') || p2pShareUrl.includes('/interactive/?s='), p2pShareUrl.slice(0, 80))

    // Playwright Chromium with a touch context: audience.js gates on
    // navigator.maxTouchPoints > 0, which desktop/headless Edge lacks
    // (it reports "unsupported" and never connects). Same approach as
    // the audience browser E2E in tests/browser.
    let pwBrowser = null
    let pwContext = null
    try {
      // Default: Playwright-bundled Chromium (proven path in CI). Set
      // FAN_E2E_AUDIENCE_CHANNEL=msedge to drive the installed Microsoft
      // Edge instead (skips the ~hundreds-of-MB browser download); keep
      // Chromium unless a full CI run has validated the Edge channel for
      // this touch-context P2P audience stage.
      pwBrowser = await chromium.launch(
        process.env.FAN_E2E_AUDIENCE_CHANNEL
          ? { channel: process.env.FAN_E2E_AUDIENCE_CHANNEL }
          : undefined,
      )
      pwContext = await pwBrowser.newContext({ hasTouch: true })
      const page = await pwContext.newPage()
      await page.goto(p2pShareUrl)
      try {
        // The share URL now lands on the interaction page, where the
        // embedded stick client reports on #stick-status (the topbar
        // #status belongs to interactive.js and only proves its relay
        // signal socket is up). audience.js: p2pActive() with signaling
        // open shows '已連線'; relay fallback shows '已連線（Relay 備援）'.
        await page.waitForFunction(() => {
          const el = document.getElementById('stick-status')
          return !!el && el.dataset.state === 'online'
            && (el.textContent || '').trim() === '已連線'
        }, null, { timeout: 45000 })
      } catch (e) {
        let diag = {}
        try {
          diag = await page.evaluate(() => ({
            url: location.href,
            statusText: document.getElementById('status')?.textContent || '',
            statusState: document.getElementById('status')?.dataset.state || '',
            hasRTC: typeof window.RTCPeerConnection !== 'undefined',
            maxTouchPoints: navigator.maxTouchPoints,
          }))
        } catch { /* ignore */ }
        console.log(`[desktop-e2e] p2p audience diagnostics: ${JSON.stringify(diag)} uiStatus=${JSON.stringify((await textOf('.status-line')).slice(0, 200))}`)
        throw e
      }
      check('browser audience connected via P2P (direct)', true)
      // Dispatch repeatedly: a single synthetic orientation event fired
      // before the stick sender's first tick can be coalesced away.
      for (let i = 0; i < 10; i += 1) {
        await page.evaluate(() => {
          window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', { gamma: 37 }))
        }).catch(() => {})
        await sleep(700)
        if ((await textOf('.status-devices').catch(() => '')).includes('1 位觀眾在線')) break
      }
      await waitForText('.status-devices', '1 位觀眾在線', 15000)
      check('p2p motion reaches host device count', true)
      await waitForText('.status-line', 'P2P 1', 15000)
      check('host UI reports P2P 1 direct peer', true)
    } finally {
      if (pwContext) await pwContext.close().catch(() => {})
      if (pwBrowser) await pwBrowser.close().catch(() => {})
    }

    const stopBtnP2p = await browser.$("//button[normalize-space()='停止服務']")
    await stopBtnP2p.waitForDisplayed({ timeout: 15000 })
    await stopBtnP2p.click()
    await waitForText('.connection-value', '互動服務未啟動', 30000)
    await waitPort(3001, false)
    check('service stopped after P2P stage', true)
  }

  // ---- 8. window hide + single instance ----
  const startBtn3 = await browser.$("//button[normalize-space()='啟動服務']")
  await startBtn3.waitForDisplayed({ timeout: 15000 })
  await startBtn3.click()
  await waitForText('.status-line', '已連線', 60000)
  const closeBtn = await browser.$('button[aria-label="關閉視窗（背景執行）"]')
  await closeBtn.waitForDisplayed({ timeout: 15000 })
  await closeBtn.click()
  // Hidden window, live process: local servers keep answering.
  await waitPort(3002, true, 10000)
  check('process + servers alive after window close (tray hide)', true)

  const second = spawn(APP_BINARY, [], {
    env: { ...process.env, FI_USER_DATA_DIR: dataDir },
    stdio: 'ignore',
  })
  second.on('error', () => {})
  try {
    await browser.$('.settings-page').waitForDisplayed({ timeout: 20000 })
    check('second launch refocuses existing window', true)
  } finally {
    if (second.exitCode === null) second.kill()
  }
  await waitUntil('exactly one app process', async () => (await appProcessCount()) === 1, 15000)
  check('exactly one app process (single instance)', true)

  const stopBtn2 = await browser.$("//button[normalize-space()='停止服務']")
  await stopBtn2.waitForDisplayed({ timeout: 15000 })
  await stopBtn2.click()
  await waitForText('.connection-value', '互動服務未啟動', 30000)
  await waitPort(3001, false)
  await waitPort(3002, false)
  check('final stop releases ports', true)
  check('no page errors recorded across journey', (await browser.execute(() => window.__e2eErrors || [])).length === 0)
} catch (err) {
  console.error(`E2E ERROR: ${err.stack || err}`)
  // Structured failure snapshot (works with no browser handle: session
  // creation failures still leave driver log + app log + this file).
  try {
    appendArtifact(path.join(ARTIFACTS_DIR, 'session-error.log'),
      `${new Date().toISOString()} E2E ERROR\n${err.stack || err}\n`)
    const failure = {
      at: new Date().toISOString(),
      error: redact(String(err.message || err)),
      stack: redact(String(err.stack || '')),
      driverListening: await driverListening().catch(() => null),
      driverPid: driverProc?.pid ?? null,
      appProcessIds: await appProcessIds().catch(() => null),
      checksPassedSoFar: results.filter(r => r.ok).length,
      checksTotal: results.length,
      driverLogTail: driverLogLines.slice(-80).map(redact),
      webviewReadinessTail: readinessTimeline.slice(-20).map(e => redact(JSON.stringify(e))),
      appLogTail: fs.existsSync(APP_LOG)
        ? fs.readFileSync(APP_LOG, 'utf8').split(/\r?\n/).slice(-40).map(redact)
        : null,
    }
    fs.writeFileSync(path.join(ARTIFACTS_DIR, 'session-failure.json'),
      JSON.stringify(failure, null, 2) + '\n')
  } catch { /* diagnostics best effort; original error still reported */ }
  if (browser) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      await browser.saveScreenshot(path.join(ARTIFACTS_DIR, `failure-${stamp}.png`))
      console.error(`[desktop-e2e] failure screenshot: artifacts/failure-${stamp}.png`)
    } catch { /* screenshot best effort */ }
  }
  check('E2E completed without exception', false, String(err.message || err))
} finally {
  if (audienceWs) {
    try { audienceWs.terminate() } catch { /* ignore */ }
  }
  if (browser) {
    await browser.deleteSession().catch(() => {})
    browser = null
  }
  for (const child of [...children]) await killChild(child)
  if (!KEEP_DATA && dataDir) {
    try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  const failed = results.filter(r => !r.ok)
  console.log(`\n=== ${results.length - failed.length}/${results.length} checks passed ===`)
  process.exit(failed.length ? 1 : 0)
}
