import { isIP } from 'node:net'

// Relay pressure/soak driver — isolated loopback test instances ONLY.
//
// This script ENFORCES its safety boundary in code (not by comment):
//   - RELAY_BASE_URL must be a plain-http loopback URL (localhost,
//     127.0.0.0/8, ::1 in any canonical IPv6 spelling, or an
//     IPv4-mapped IPv6 address whose embedded IPv4 is in 127.0.0.0/8).
//     Node's URL parser reports IPv6 hostnames WITH brackets
//     ("[::1]") and normalizes numeric/hex IPv4 forms to dotted
//     decimal, so the check runs on that canonical hostname (brackets
//     stripped, `node:net` isIP as the syntax oracle). Public hosts,
//     look-alike hostnames, non-loopback IPv6, https endpoints,
//     embedded credentials and non-root paths are rejected before any
//     request is made.
//   - Every HTTP fetch uses redirect:'error': a redirect is a failed
//     request, never silently followed out of the loopback boundary
//     (including to another loopback port).
//   - FI_SOAK_EXPECTED_COMMIT is required and must exactly match the
//     relay's /health build.commit. (That value is operator-supplied
//     metadata, not a binary-hash proof — verify the binary SHA256
//     separately, e.g. against the CI artifact.)
//   - clients / durationSec / motionPerSec are range-validated.
// A run only exits 0 when every expected client connected, nothing
// disconnected unexpectedly, motion delivery met the ratio bound
// (default 99.9%), dropped counters did not grow (default allowlist 0),
// RSS stayed under the cap, no /health sample failed (any health
// error fails the verdict), the relay returned to its pre-run
// connections/clients/sessions baseline, and the test session was
// deleted (DELETE /v1/sessions/{id}) instead of being left for TTL.
// Session-count baseline: recovery requires sessions back at the
// pre-run baseline, except that a delta remaining AFTER this run's
// own session was confirmed deleted (DELETE ok) cannot be attributed
// to this run (soak creates exactly one session) — that delta is
// recorded as external interference (recovery.sessionBaselineDelta /
// externalSessionDeltaSuspected), not as a soak leak. Soak is only
// supported against an isolated instance; external sessions during
// a run make the baseline itself unstable and are surfaced, not
// silently absorbed. Anything else exits non-zero with the failures
// listed in the JSON summary's `verdict` field. Every socket is
// tracked from creation and every handshake timeout closes its
// socket; teardown aborts in-flight fetches so no new connection can
// appear after cleanup.
// Session-create interruption: the create POST carries a per-run
// Idempotency-Key and is abort-tracked like every other fetch. If a
// signal/timeout aborts it before the response body is parsed, the
// relay may already hold a session whose tokens were lost. Teardown
// then retries the create ONCE with the same key: a completed create
// replays the identical session+tokens (relay singleflight), a
// never-started create makes one session that the same cleanup then
// DELETEs — either way no orphan is left by that path, and no other
// session (different key) is ever touched. Residual risk, stated
// plainly: if that bounded retry also fails (relay unreachable), an
// orphan session may remain until the relay reclaims it (unclaimed
// sessions expire after RELAY_UNCLAIMED_SESSION_MS, default 5 min);
// the summary then reports sessionCreateUnknown=true, the verdict
// fails, and the operator must let TTL reclaim it / restart the
// isolated test relay. Soak never deletes sessions it did not create.
//
// Usage (Node.js >= 22, no dependencies — uses the global WebSocket):
//   FI_SOAK_EXPECTED_COMMIT=<full-sha> \
//     node tools/soak/relay-soak.mjs <clients> <durationSec> <motionPerSec> [label]
//   RELAY_BASE_URL=http://127.0.0.1:18787 FI_SOAK_EXPECTED_COMMIT=<sha> \
//     node tools/soak/relay-soak.mjs 200 86400 10 soak24h
// Optional env: FI_SOAK_MAX_RSS_BYTES (default 512 MiB),
//   FI_SOAK_MIN_DELIVERY_RATIO (default 0.999),
//   FI_SOAK_MAX_DROPPED_DELTA (default 0),
//   FI_SOAK_RECOVERY_TIMEOUT_SEC (default 30).
// Output: one JSON summary on stdout (health sampled every 5s inside
// `healthSamples`; latency is client-send ts -> host-receive time,
// sampled 1-in-16). Exit codes: 0 = verdict pass, 1 = test failure or
// aborted run, 2 = argument/environment validation failure.
// SIGINT/SIGTERM stop the load, close every socket, wait (bounded) for
// the relay to recover, print the summary and exit non-zero.

function fatalValidation(msg) {
  console.log(JSON.stringify({ label: process.argv[5] || 'run', fatal: msg, phase: 'validation' }))
  process.exit(2)
}

// --- argument + environment validation (before any network I/O) ---

const clientsN = Number(process.argv[2] ?? '50')
const durationSec = Number(process.argv[3] ?? '30')
const motionPerSec = Number(process.argv[4] ?? '10')
const label = process.argv[5] || 'run'

if (!Number.isInteger(clientsN) || clientsN < 1 || clientsN > 1000) {
  fatalValidation(`clients must be an integer in [1, 1000], got ${process.argv[2]}`)
}
if (!Number.isInteger(durationSec) || durationSec < 1 || durationSec > 90000) {
  fatalValidation(`durationSec must be an integer in [1, 90000], got ${process.argv[3]}`)
}
if (!Number.isFinite(motionPerSec) || motionPerSec <= 0 || motionPerSec > 1000) {
  fatalValidation(`motionPerSec must be a number in (0, 1000], got ${process.argv[4]}`)
}

function envNumber(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) fatalValidation(`${name} must be a finite number, got ${raw}`)
  return n
}
const maxRssBytes = envNumber('FI_SOAK_MAX_RSS_BYTES', 512 * 1024 * 1024)
if (maxRssBytes <= 0) fatalValidation('FI_SOAK_MAX_RSS_BYTES must be > 0')
const minDeliveryRatio = envNumber('FI_SOAK_MIN_DELIVERY_RATIO', 0.999)
if (minDeliveryRatio < 0 || minDeliveryRatio > 1) {
  fatalValidation('FI_SOAK_MIN_DELIVERY_RATIO must be within [0, 1]')
}
const maxDroppedDelta = envNumber('FI_SOAK_MAX_DROPPED_DELTA', 0)
if (!Number.isInteger(maxDroppedDelta) || maxDroppedDelta < 0) {
  fatalValidation('FI_SOAK_MAX_DROPPED_DELTA must be a non-negative integer')
}
const recoveryTimeoutSec = envNumber('FI_SOAK_RECOVERY_TIMEOUT_SEC', 30)
if (!Number.isInteger(recoveryTimeoutSec) || recoveryTimeoutSec < 1 || recoveryTimeoutSec > 600) {
  fatalValidation('FI_SOAK_RECOVERY_TIMEOUT_SEC must be an integer in [1, 600]')
}

const expectedCommit = (process.env.FI_SOAK_EXPECTED_COMMIT || '').trim()
if (!expectedCommit) {
  fatalValidation(
    'FI_SOAK_EXPECTED_COMMIT is required: refusal to run against an unverified binary '
    + '(set it to the exact /health build.commit of the isolated test relay)',
  )
}

// Expand a syntactically valid IPv6 address (node:net isIP is the
// syntax oracle, including dotted-quad tails) to eight 16-bit groups,
// or return null. Handles "::" compression in either position and an
// embedded IPv4 tail (which Node's URL parser usually rewrites to two
// hex groups, e.g. [::ffff:127.0.0.1] -> "[::ffff:7f00:1]", but a
// dotted tail is accepted here too so the check does not depend on
// that normalization detail).
function ipv6Groups(bare) {
  if (isIP(bare) !== 6) return null
  let s = bare.toLowerCase()
  let v4Groups = []
  if (s.includes('.')) {
    const cut = s.lastIndexOf(':')
    if (cut < 0) return null
    const v4 = s.slice(cut + 1)
    if (isIP(v4) !== 4) return null
    const o = v4.split('.').map(Number)
    v4Groups = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]]
    s = s.slice(0, cut)
  }
  const parseSide = (side) => {
    if (side === '') return []
    const parts = side.split(':')
    if (parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null
    return parts.map((p) => parseInt(p, 16))
  }
  let head
  let tail = []
  const dc = s.indexOf('::')
  if (dc >= 0) {
    if (s.indexOf('::', dc + 2) >= 0) return null
    head = parseSide(s.slice(0, dc))
    tail = parseSide(s.slice(dc + 2))
    if (head === null || tail === null) return null
  } else {
    head = parseSide(s)
    if (head === null) return null
  }
  const explicit = head.length + tail.length + v4Groups.length
  const missing = 8 - explicit
  if (missing < 0) return null
  if (dc < 0 && missing !== 0) return null
  return [...head, ...Array(missing).fill(0), ...tail, ...v4Groups]
}

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase()
  // Node URL reports IPv6 hostnames bracketed ("[::1]"); strip exactly
  // one bracket pair before node:net sees the address.
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (bare === 'localhost') return true
  if (isIP(bare) === 4) {
    // Canonical dotted decimal (the URL parser has already folded
    // octal/hex/single-integer spellings into this form).
    return bare.split('.')[0] === '127'
  }
  if (isIP(bare) === 6) {
    const g = ipv6Groups(bare)
    if (!g) return false
    const isCompatOrMappedZero = g.slice(0, 5).every((x) => x === 0)
    // ::1 in any spelling (URL normalization yields "::1", but accept
    // the expanded form too).
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true
    // IPv4-mapped ::ffff:a.b.c.d whose embedded IPv4 is loopback.
    if (isCompatOrMappedZero && g[5] === 0xffff && (g[6] >> 8) === 127) return true
    return false
  }
  return false
}

// Loopback-only base URL enforcement.
function loopbackBase(raw) {
  let u
  try { u = new URL(raw) } catch { fatalValidation(`RELAY_BASE_URL is not a valid URL: ${raw}`) }
  if (u.protocol !== 'http:') {
    fatalValidation(`RELAY_BASE_URL must be plain http loopback, got protocol ${u.protocol}`)
  }
  if (u.username || u.password) {
    fatalValidation('RELAY_BASE_URL must not embed credentials')
  }
  if (u.pathname !== '/' && u.pathname !== '') {
    fatalValidation(`RELAY_BASE_URL must have no path component, got ${u.pathname}`)
  }
  if (!isLoopbackHost(u.hostname)) {
    fatalValidation(
      `RELAY_BASE_URL host must be loopback (localhost / 127.0.0.0/8 / ::1 / IPv4-mapped loopback), got "${u.hostname}"`,
    )
  }
  return u.origin
}
const BASE = loopbackBase(process.env.RELAY_BASE_URL || 'http://127.0.0.1:18787')
const WSBase = BASE.replace(/^http/, 'ws')

// --- run state ---

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function pct(sorted, p) {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx]
}

async function health() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const r = await fetch(`${BASE}/health`, { signal: controller.signal, redirect: 'error' })
    if (!r.ok) throw new Error(`health HTTP ${r.status}`)
    return await r.json()
  } finally {
    clearTimeout(timer)
  }
}

function healthNumbers(h) {
  // Returns the failing field name, or null when every field the run
  // depends on is present and numeric.
  for (const k of ['sessions', 'clients', 'connections', 'droppedMotions', 'droppedFrames']) {
    if (typeof h?.[k] !== 'number' || !Number.isFinite(h[k])) return k
  }
  if (typeof h?.resources?.rssBytes !== 'number') return 'resources.rssBytes'
  return null
}

const summary = {
  label, base: BASE, clients: clientsN, durationSec, motionPerSec,
  expectedCommit,
  connected: 0, disconnected: 0, connectErrors: 0, hostClosedUnexpectedly: false,
  motionsSent: 0, motionsReceivedByHost: 0, deliveryRatio: null,
  joinsSeenByHost: 0, leavesSeenByHost: 0,
  heartbeatsSent: 0, errors: [], aborted: null,
  latencySamples: 0, latencyP50Ms: null, latencyP95Ms: null, latencyMaxMs: null,
  healthSamples: [], healthErrors: 0, finalHealth: null, startHealth: null,
  sessionCreated: false, sessionDeleted: null, sessionDeleteError: null,
  sessionCreateUnknown: false, sessionCleanupViaRetry: false,
  recovery: null, verdict: null,
  startedAt: new Date().toISOString(),
}
const latencies = []
let stop = false
let teardownPromise = null
let samplerPromise = null
let hostWs = null
let testSession = null
let sessionDeleteAttempted = false
// Session-create lifecycle for interrupt-safe cleanup (see header):
// 'not-started' | 'inflight' | 'created' | 'failed-http' | 'unknown'.
// An explicit HTTP error response means the relay created nothing;
// 'inflight'/'unknown' means a session may exist with lost tokens and
// teardown must recover it via the idempotency-key retry.
let sessionCreateState = 'not-started'
const sessionCreateIdemKey = typeof globalThis.crypto?.randomUUID === 'function'
  ? globalThis.crypto.randomUUID()
  : `soak-${process.pid}-${Date.now()}`
const sockets = []
const timers = []
// Every in-flight connect attempt and cancellable fetch, so teardown
// (signal or normal end) can stop them all instead of letting new
// sockets/timers appear after cleanup already swept.
const inflightConnects = new Set()
const pendingFetches = new Set()

function closeSocketQuietly(ws) {
  try { ws.close() } catch { /* already closing/closed */ }
}

// Wait for a socket's handshake, guaranteeing the socket itself is
// closed on timeout or error: a late-opening socket can never outlive
// the run untracked (it is also registered in `sockets` immediately
// at creation by the callers).
function waitOpen(ws, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      closeSocketQuietly(ws)
      reject(new Error(`${label} ws handshake timeout after ${timeoutMs}ms`))
    }, timeoutMs)
    ws.onopen = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ws)
    }
    ws.onerror = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      closeSocketQuietly(ws)
      reject(new Error(`${label} ws error during handshake`))
    }
  })
}

function postCreateSession(signal) {
  return fetch(`${BASE}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': sessionCreateIdemKey },
    body: JSON.stringify({ mode: 'vps-relay' }),
    redirect: 'error',
    signal,
  })
}

// Recover a possibly-created session whose create response was lost
// to an abort: retry the create once with the same Idempotency-Key.
// The relay replays the identical session+tokens for a completed
// create (singleflight entry, 2-minute TTL covers teardown timing),
// or creates exactly one session if the original never landed —
// which the caller then DELETEs immediately below. Bounded by its
// own 5s abort; never touches any other session.
async function recoverCreatedSessionViaIdempotency() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const r = await postCreateSession(controller.signal)
    if (!r.ok) throw new Error(`idempotent create replay HTTP ${r.status}`)
    const created = await r.json()
    testSession = { id: created.session.id, hostToken: created.hostToken }
    sessionCreateState = 'created'
    summary.sessionCreated = true
    summary.sessionCleanupViaRetry = true
  } finally {
    clearTimeout(timer)
  }
}

async function deleteTestSession() {
  if (sessionDeleteAttempted) return
  if (!testSession) {
    if (sessionCreateState !== 'inflight' && sessionCreateState !== 'unknown') return
    sessionDeleteAttempted = true
    try {
      await recoverCreatedSessionViaIdempotency()
    } catch (e) {
      summary.sessionDeleted = false
      summary.sessionDeleteError = `idempotent cleanup retry failed: ${e.message} (possible orphan until relay unclaimed-session TTL)`
      return
    }
    if (!testSession) return
  } else {
    sessionDeleteAttempted = true
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const r = await fetch(`${BASE}/v1/sessions/${testSession.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${testSession.hostToken}` },
      signal: controller.signal,
      redirect: 'error',
    })
    summary.sessionDeleted = r.ok
    if (!r.ok) summary.sessionDeleteError = `HTTP ${r.status}`
  }
  catch (e) {
    summary.sessionDeleted = false
    summary.sessionDeleteError = e.message
  }
  finally {
    clearTimeout(timer)
  }
}

async function teardown() {
  if (teardownPromise) return teardownPromise
  teardownPromise = (async () => {
    stop = true
    for (const t of timers) clearInterval(t)
    timers.length = 0
    // Abort every in-flight connect fetch so no new socket can be
    // created from here on; attempts already past the fetch settle
    // via their tracked sockets being closed below.
    for (const controller of pendingFetches) {
      try { controller.abort() } catch { /* ignore */ }
    }
    pendingFetches.clear()
    // Drain window: let the relay's batch flusher deliver motions that
    // were already sent before the host socket closes.
    await sleep(2000)
    const settleInflight = () => Promise.allSettled([...inflightConnects])
    await Promise.race([settleInflight(), sleep(3000)])
    for (const ws of sockets) closeSocketQuietly(ws)
    sockets.length = 0
    await sleep(500)
    // Second sweep: anything an in-flight attempt opened while the
    // first sweep ran still gets closed before we proceed.
    await Promise.race([settleInflight(), sleep(3000)])
    for (const ws of sockets) closeSocketQuietly(ws)
    sockets.length = 0
    if (hostWs) { closeSocketQuietly(hostWs); hostWs = null }
    if (samplerPromise) {
      await Promise.race([samplerPromise.catch(() => {}), sleep(7000)])
      samplerPromise = null
    }
    // Remove the test session instead of leaving it to TTL; failure
    // here fails the verdict (see printSummaryAndExit).
    await deleteTestSession()
    // Bounded wait for the relay to return to the pre-run baseline.
    const target = summary.startHealth
    let recovered = false
    const waited = { seconds: 0 }
    if (target) {
      for (let s = 0; s < recoveryTimeoutSec; s++) {
        try {
          const h = await health()
          summary.finalHealth = h
          waited.seconds = s + 1
          // Sessions baseline: exact return is required unless this
          // run's own session deletion was confirmed by the relay.
          // A residual delta after a confirmed DELETE cannot be this
          // run's session (soak creates exactly one, now deleted), so
          // it is recorded below as external interference rather than
          // attributed as a soak leak. Without a confirmed deletion a
          // positive delta is treated as a possible soak leak.
          const sessionsBack = h.sessions === target.sessions || summary.sessionDeleted === true
          if (h.connections === target.connections && h.clients === target.clients && sessionsBack) {
            recovered = true
            break
          }
        } catch { /* keep polling until the bound */ }
        await sleep(1000)
      }
    }
    if (!summary.finalHealth) {
      summary.finalHealth = await health().catch((e) => ({ error: e.message }))
    }
    const finH = summary.finalHealth
    const hasFinNums = finH
      && typeof finH.connections === 'number'
      && typeof finH.clients === 'number'
      && typeof finH.sessions === 'number'
    const sessionDelta = target && hasFinNums ? finH.sessions - target.sessions : null
    summary.recovery = {
      ok: recovered,
      waitedSec: waited.seconds,
      timeoutSec: recoveryTimeoutSec,
      target: target
        ? { connections: target.connections, clients: target.clients, sessions: target.sessions }
        : null,
      final: hasFinNums
        ? { connections: finH.connections, clients: finH.clients, sessions: finH.sessions }
        : null,
      sessionBaselineDelta: sessionDelta,
      externalSessionDeltaSuspected: sessionDelta !== null && sessionDelta > 0 && summary.sessionDeleted === true,
    }
  })()
  return teardownPromise
}

let summaryPrinted = false
function printSummaryAndExit(code) {
  // Exactly one summary per run: a signal handler and the main flow
  // can both reach this point during teardown; the second call is a
  // no-op (the first call's flush-then-exit terminates the process).
  if (summaryPrinted) return
  summaryPrinted = true
  latencies.sort((a, b) => a - b)
  summary.latencySamples = latencies.length
  summary.latencyP50Ms = pct(latencies, 50)
  summary.latencyP95Ms = pct(latencies, 95)
  summary.latencyMaxMs = latencies.length ? latencies[latencies.length - 1] : null
  summary.deliveryRatio = summary.motionsSent > 0
    ? summary.motionsReceivedByHost / summary.motionsSent
    : null

  const failures = []
  if (summary.connected !== clientsN) {
    failures.push(`connected ${summary.connected}/${clientsN}`)
  }
  if (summary.connectErrors !== 0) failures.push(`connectErrors=${summary.connectErrors}`)
  if (summary.disconnected !== 0) failures.push(`unexpectedDisconnects=${summary.disconnected}`)
  if (summary.hostClosedUnexpectedly) failures.push('host socket closed unexpectedly')
  if (summary.motionsSent === 0) {
    failures.push('no motions sent')
  } else if (summary.deliveryRatio === null || summary.deliveryRatio < minDeliveryRatio) {
    failures.push(
      `deliveryRatio ${summary.deliveryRatio} < ${minDeliveryRatio} `
      + `(sent=${summary.motionsSent} received=${summary.motionsReceivedByHost})`,
    )
  }
  const start = summary.startHealth
  const fin = summary.finalHealth
  if (start && fin && typeof fin.droppedMotions === 'number' && typeof start.droppedMotions === 'number') {
    const dM = fin.droppedMotions - start.droppedMotions
    const dF = fin.droppedFrames - start.droppedFrames
    if (dM > maxDroppedDelta) failures.push(`droppedMotionsDelta=${dM} > ${maxDroppedDelta}`)
    if (dF > maxDroppedDelta) failures.push(`droppedFramesDelta=${dF} > ${maxDroppedDelta}`)
  } else {
    failures.push('missing dropped-counter health readings for verdict')
  }
  if (summary.healthErrors > 0) failures.push(`healthErrors=${summary.healthErrors}`)
  if (summary.sessionCreated && summary.sessionDeleted !== true) {
    failures.push(`test session not deleted (${summary.sessionDeleteError || 'not attempted'})`)
  }
  if (summary.sessionCreateUnknown && summary.sessionDeleted !== true) {
    failures.push(
      'session create outcome unknown after abort and cleanup unconfirmed '
      + '(possible orphan until relay unclaimed-session TTL reclaims it)',
    )
  }
  if (summary.aborted) failures.push(`aborted: ${summary.aborted}`)
  if (!summary.recovery?.ok) failures.push('relay did not return to baseline connections/clients/sessions within recovery timeout (see recovery.sessionBaselineDelta)')
  summary.verdict = { pass: failures.length === 0, failures }
  const exitCode = code === 0 && failures.length === 0 ? 0 : 1
  // Flush stdout before exiting so the JSON summary is never truncated
  // when piped, even if stray timers are still pending.
  process.stdout.write(`${JSON.stringify(summary, null, 1)}\n`, () => process.exit(exitCode))
}

let signalStarted = false
async function onSignal(sig) {
  if (signalStarted) return
  signalStarted = true
  if (!summary.aborted) summary.aborted = `signal:${sig}`
  try { await teardown() } catch { /* best effort */ }
  printSummaryAndExit(1)
}
process.on('SIGINT', () => { void onSignal('SIGINT') })
process.on('SIGTERM', () => { void onSignal('SIGTERM') })

async function main() {
  // Pre-flight: health must answer, be ok, carry the exact expected
  // build commit, and expose every counter the verdict needs. Any of
  // these missing means we do not create a session at all.
  let h0
  try {
    h0 = await health()
  } catch (e) {
    summary.aborted = `pre-flight health failed: ${e.message}`
    await teardown()
    printSummaryAndExit(1)
    return
  }
  summary.startHealth = h0
  if (h0.ok !== true) {
    summary.aborted = 'pre-flight health ok !== true'
    await teardown()
    printSummaryAndExit(1)
    return
  }
  if (h0.build?.commit !== expectedCommit) {
    summary.aborted = `build.commit mismatch: expected ${expectedCommit}, got ${h0.build?.commit}`
    await teardown()
    printSummaryAndExit(1)
    return
  }
  const missing = healthNumbers(h0)
  if (missing) {
    summary.aborted = `pre-flight health missing numeric field: ${missing}`
    await teardown()
    printSummaryAndExit(1)
    return
  }

  // Abort-tracked create (10s bound, teardown-abortable, idempotency
  // key for interrupt recovery — see deleteTestSession). testSession
  // is assigned the moment the body parses; an abort before that
  // leaves sessionCreateState 'unknown' for the cleanup retry.
  sessionCreateState = 'inflight'
  const createController = new AbortController()
  pendingFetches.add(createController)
  const createTimer = setTimeout(() => { try { createController.abort() } catch { /* ignore */ } }, 10000)
  let created
  try {
    const createRes = await postCreateSession(createController.signal)
    if (!createRes.ok) {
      sessionCreateState = 'failed-http'
      throw new Error(`create session failed: ${createRes.status}`)
    }
    created = await createRes.json()
  } catch (e) {
    if (sessionCreateState === 'inflight') {
      sessionCreateState = 'unknown'
      summary.sessionCreateUnknown = true
    }
    throw e
  } finally {
    clearTimeout(createTimer)
    pendingFetches.delete(createController)
  }
  const sessionId = created.session.id
  const hostToken = created.hostToken
  const joinUrl = created.joinUrl
  const joinToken = new URL(joinUrl).searchParams.get('t')
  testSession = { id: sessionId, hostToken }
  sessionCreateState = 'created'
  summary.sessionCreated = true

  // Host socket first (counts joins/motions). Tracked from creation,
  // before the handshake completes, so teardown can always close it.
  const host = new WebSocket(`${WSBase}/signal?role=host&v=1&session=${sessionId}&token=${hostToken}`)
  sockets.push(host)
  hostWs = host
  let sampleCounter = 0
  host.onmessage = (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    if (msg.type === 'client-joined') summary.joinsSeenByHost++
    else if (msg.type === 'client-left') summary.leavesSeenByHost++
    else if (msg.type === 'relay-batch' && Array.isArray(msg.events)) {
      for (const item of msg.events) {
        if (item.event && item.event.type === 'motion') {
          summary.motionsReceivedByHost++
          if ((sampleCounter++ & 15) === 0) {
            const lat = Date.now() - item.event.ts
            if (lat >= 0 && lat < 60000) latencies.push(lat)
          }
        }
      }
    } else if (msg.type === 'relay' && msg.event && msg.event.type === 'motion') {
      summary.motionsReceivedByHost++
    }
  }
  host.onclose = () => { if (!stop) summary.hostClosedUnexpectedly = true }
  await waitOpen(host, 10000, 'host')

  // Health sampler during the run (every 5s). Bounded failure policy:
  // 3 consecutive failures abort the run instead of being ignored.
  let consecutiveHealthFailures = 0
  samplerPromise = (async () => {
    while (!stop) {
      try {
        const h = await health()
        // A malformed health body is a health error, not a sample:
        // it must move the failure counter the verdict reads.
        const badField = healthNumbers(h)
        if (badField) throw new Error(`health missing numeric field: ${badField}`)
        consecutiveHealthFailures = 0
        summary.healthSamples.push({
          t: Math.round((Date.now() - Date.parse(summary.startedAt)) / 1000),
          connections: h.connections, clients: h.clients, sessions: h.sessions,
          droppedMotions: h.droppedMotions, droppedFrames: h.droppedFrames,
          rssBytes: h.resources ? h.resources.rssBytes : null,
          connected: summary.connected,
          motionsSent: summary.motionsSent,
          motionsReceivedByHost: summary.motionsReceivedByHost,
        })
        if (h.resources && h.resources.rssBytes > maxRssBytes) {
          summary.aborted = `rss ${h.resources.rssBytes} > ${maxRssBytes} bytes at t=${summary.healthSamples.at(-1).t}s`
          stop = true
        }
      } catch (e) {
        summary.healthErrors++
        consecutiveHealthFailures++
        if (summary.errors.length < 20) summary.errors.push(`health: ${e.message}`)
        if (consecutiveHealthFailures >= 3 && !summary.aborted) {
          summary.aborted = 'health unreachable: 3 consecutive failures'
          stop = true
        }
      }
      await sleep(5000)
    }
  })()

  // Clients.
  const connectOne = async (i) => {
    const attempt = (async () => {
    try {
      if (stop) return null
      const controller = new AbortController()
      pendingFetches.add(controller)
      const fetchTimer = setTimeout(() => { try { controller.abort() } catch { /* ignore */ } }, 10000)
      let cred
      try {
        const r = await fetch(`${BASE}/v1/sessions/${sessionId}/connect?t=${joinToken}`, { method: 'POST', signal: controller.signal, redirect: 'error' })
        if (!r.ok) throw new Error(`connect endpoint ${r.status}`)
        cred = await r.json()
      } finally {
        clearTimeout(fetchTimer)
        pendingFetches.delete(controller)
      }
      if (stop) return null
      const ws = new WebSocket(`${WSBase}/signal?role=client&v=1&session=${sessionId}&cid=${cred.clientId}&credential=${cred.credential}`)
      // Tracked from creation: a socket still handshaking when
      // teardown runs is closed by the sweep, never left behind —
      // including one whose handshake completes after its timeout
      // already rejected the attempt (waitOpen closes it).
      sockets.push(ws)
      await waitOpen(ws, 15000, `client ${i}`)
      if (stop) {
        closeSocketQuietly(ws)
        return null
      }
      ws.onclose = () => { if (!stop) summary.disconnected++ }
      ws.onerror = () => {}
      summary.connected++
      let seq = 0
      const intervalMs = Math.max(10, Math.round(1000 / motionPerSec))
      const timer = setInterval(() => {
        if (stop || ws.readyState !== WebSocket.OPEN) return
        seq++
        const ev = { type: 'motion', gamma: (seq % 40) - 20, seq, ts: Date.now() }
        try {
          ws.send(JSON.stringify({ type: 'relay', event: ev }))
          summary.motionsSent++
        } catch { /* counted via disconnects */ }
      }, intervalMs)
      const hb = setInterval(() => {
        if (stop || ws.readyState !== WebSocket.OPEN) return
        seq++
        try {
          ws.send(JSON.stringify({ type: 'relay', event: { type: 'heartbeat', seq, ts: Date.now() } }))
          summary.heartbeatsSent++
        } catch { /* ignore */ }
      }, 4000)
      timers.push(timer, hb)
      return ws
    } catch (e) {
      // Failures caused by teardown itself (aborted fetch, socket
      // closed by the sweep) are not connect errors of the run.
      if (!stop) {
        summary.connectErrors++
        if (summary.errors.length < 20) summary.errors.push(`client ${i}: ${e.message}`)
      }
      return null
    }
    })()
    inflightConnects.add(attempt)
    return attempt.finally(() => { inflightConnects.delete(attempt) })
  }
  // Connect in small parallel batches to mimic a join wave without
  // exhausting local file descriptors in one burst.
  for (let i = 0; i < clientsN; i += 25) {
    if (stop) break
    const batch = []
    for (let j = i; j < Math.min(clientsN, i + 25); j++) batch.push(connectOne(j))
    await Promise.all(batch)
  }

  // Interruptible wait: the RSS guard / health-failure abort (or a
  // signal, handled above) ends the run early instead of riding on.
  for (let waited = 0; waited < durationSec && !stop; waited++) {
    await sleep(1000)
  }
  await teardown()
  printSummaryAndExit(0)
}

main().catch(async (e) => {
  if (!summary.aborted) summary.aborted = `fatal: ${e.message}`
  try { await teardown() } catch { /* best effort */ }
  printSummaryAndExit(1)
})
