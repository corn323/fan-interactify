// Audience REAL-BROWSER multi-tab negotiation-identity test.
//
// Complements the vm/unit scenarios in audience-negotiation-test.mjs
// (which stub storage) with a real Chromium profile: sessionStorage
// isolation between tabs, opener-copy semantics of window.open,
// shared-IndexedDB monotonic sequences across tabs (including two
// opener-copied tabs allocating concurrently), and identity
// rotation after a selective counters-database reset — proven once
// via the localStorage marker and once via the separate marker
// database alone (localStorage + session markers removed). Finally
// it blocks every marker write in a fresh tab (sessionStorage +
// localStorage history keys throw, marker-database open errors) and
// proves fail-closed behaviour in a real Chromium profile: no offer
// is minted on the unverifiable identity, while the relay path
// still delivers the tab's heartbeat to the host.
//
// Prerequisites: `cargo build --release -p fi-relay` (or
// FAN_E2E_RELAY_BIN), tests/browser deps installed, Playwright
// Chromium. Run: node tests/browser/audience-multitab-test.mjs
// Suggested CI placement: the audience-browser-e2e job, after the
// failover E2E (same relay binary + browser install).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import WebSocket from 'ws'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PORT = 18817
const INTERNAL = 'e2e-multitab-internal-0123456789'
const CREDENTIAL = 'e2e-multitab-credential-0123456789'
const relayBin = process.env.FAN_E2E_RELAY_BIN
  || path.join(root, 'target/release', process.platform === 'win32' ? 'fi-relay.exe' : 'fi-relay')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` -- ${detail}` : ''}`)
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(label, fn, timeoutMs = 30000, stepMs = 250) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last }
    catch { /* keep polling */ }
    await sleep(stepMs)
  }
  throw new Error(`timeout waiting for: ${label}`)
}
function seqOf(negotiationId) {
  const m = /^n2-(\d+)-/.exec(String(negotiationId || ''))
  return m ? Number(m[1]) : null
}
// Delete the counters database with ONE request. If other
// connections block it, onblocked fires but the SAME request succeeds
// once they drain (audience tabs close their connections on
// versionchange); issuing repeated deleteDatabase calls queues them
// behind the pending one and can hang. Bounded at 20s in-page.
async function deleteCountersDb(page) {
  return page.evaluate(async (dbName) => {
    return await new Promise((resolve) => {
      let finished = false
      const finish = (v) => { if (!finished) { finished = true; resolve(v) } }
      const req = indexedDB.deleteDatabase(dbName)
      req.onsuccess = () => finish(true)
      req.onerror = () => finish(false)
      req.onblocked = () => {}
      setTimeout(() => finish(false), 20000)
    })
  }, 'fan-interactify-negotiation')
}

let relay = null
let browser = null
try {
  const healthUrl = `http://127.0.0.1:${PORT}/health`
  try { await fetch(healthUrl); throw new Error(`port ${PORT} already in use -- aborting`) }
  catch (e) { if (String(e.message).includes('already in use')) throw e }
  if (!fs.existsSync(relayBin)) throw new Error(`relay binary missing: ${relayBin}`)
  relay = spawn(relayBin, [], {
    cwd: root,
    env: {
      ...process.env,
      RELAY_HOST: '127.0.0.1',
      RELAY_PORT: String(PORT),
      RELAY_NODE_ID: 'multitab-1',
      RELAY_PUBLIC_URL: `http://127.0.0.1:${PORT}`,
      RELAY_AUDIENCE_DIR: path.join(root, 'audience'),
      RELAY_INTERNAL_SECRET: INTERNAL,
      RELAY_CREDENTIAL_SECRET: CREDENTIAL,
      RUST_LOG: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  relay.stderr.on('data', d => process.stderr.write(`[relay] ${d}`))
  await waitFor('relay health', async () => (await (await fetch(healthUrl)).json()).ok === true)

  const createRes = await fetch(`http://127.0.0.1:${PORT}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'multitab-e2e-1' },
    body: JSON.stringify({ mode: 'vps-p2p' }),
  })
  if (!createRes.ok) throw new Error(`create session failed: ${createRes.status}`)
  const created = await createRes.json()
  const sessionId = created.session.id
  const joinUrl = new URL(created.joinUrl)
  const joinToken = joinUrl.searchParams.get('t')
  const audienceUrl = `http://127.0.0.1:${PORT}/j/${sessionId}?t=${joinToken}`

  // Fake host: captures forwarded offers (never answers; retry mints
  // are fine — assertions are per-identity monotonicity, not counts).
  const hostMessages = []
  const hostWs = new WebSocket(
    `ws://127.0.0.1:${PORT}/signal?v=1&role=host&session=${sessionId}&token=${created.hostToken}&epoch=${created.sessionEpoch}`,
  )
  hostWs.on('message', (data) => {
    try { hostMessages.push(JSON.parse(data.toString())) }
    catch { /* ignore */ }
  })
  await new Promise((resolve, reject) => {
    hostWs.once('open', resolve)
    hostWs.once('error', reject)
  })
  const offersFor = (clientId) => hostMessages
    .filter(m => m.type === 'signal' && m.clientId === clientId && m.data?.kind === 'offer')
    .map(m => seqOf(m.data.negotiationId))
    .filter(s => s !== null)
  const clientKey = `fan-interactify-client:${sessionId}`
  const markerKeyFor = (cid) => `fan-interactify-negotiation-history:${sessionId}:${cid}`
  const readClientId = (page) => page.evaluate(
    (k) => sessionStorage.getItem(k), clientKey,
  )

  browser = await chromium.launch()
  const ctx = await browser.newContext({ hasTouch: true })

  // ---- P1: two fresh tabs have isolated sessionStorage identities ----
  const pageA = await ctx.newPage()
  pageA.on('pageerror', e => console.log(`[pageA pageerror] ${e.message}`))
  await pageA.goto(audienceUrl)
  const idA = await waitFor('tab A clientId', () => readClientId(pageA))
  await waitFor('tab A first offer', () => offersFor(idA).length >= 1)
  check('P1 tab A offer sequence starts at 1', offersFor(idA)[0] === 1, `seqs=${offersFor(idA)}`)

  const pageB = await ctx.newPage()
  await pageB.goto(audienceUrl)
  const idB = await waitFor('tab B clientId', () => readClientId(pageB))
  check('P1 fresh tab B gets a distinct identity (sessionStorage isolation)', idB !== idA, `${idA} vs ${idB}`)
  await waitFor('tab B first offer', () => offersFor(idB).length >= 1)
  check('P1 tab B offer sequence starts its own space at 1', offersFor(idB)[0] === 1, `seqs=${offersFor(idB)}`)

  // ---- P2: window.open copies the opener's sessionStorage ----
  const popupPromise = ctx.waitForEvent('page', { timeout: 15000 })
  await pageA.evaluate((url) => window.open(url, '_blank'), audienceUrl)
  const pageC = await popupPromise
  await pageC.waitForLoadState('load').catch(() => {})
  const idC = await waitFor('opener-copy tab clientId', () => readClientId(pageC))
  check('P2 opener-copied tab shares the opener identity', idC === idA, `${idC} vs ${idA}`)
  await waitFor('copied tab offer beyond tab A first seq', () => {
    const seqs = offersFor(idA)
    return seqs.length >= 2 && seqs[seqs.length - 1] > seqs[0]
  })
  const seqsA = offersFor(idA)
  check(
    'P2 copied tab continues the shared identity sequence (shared IndexedDB)',
    seqsA.every((s, i) => i === 0 || s > seqsA[i - 1]),
    `seqs=${seqsA}`,
  )
  // ---- P2b: two opener-copied tabs allocate concurrently ----
  {
    const beforeSeqs = new Set(offersFor(idA))
    const popup1Promise = ctx.waitForEvent('page', { timeout: 15000 })
    const popup2Promise = ctx.waitForEvent('page', { timeout: 15000 })
    await pageA.evaluate((url) => { window.open(url, '_blank'); window.open(url, '_blank') }, audienceUrl)
    const [pageD1, pageD2] = await Promise.all([popup1Promise, popup2Promise])
    await pageD1.waitForLoadState('load').catch(() => {})
    await pageD2.waitForLoadState('load').catch(() => {})
    const [idD1, idD2] = await Promise.all([readClientId(pageD1), readClientId(pageD2)])
    check('P2b concurrent opener tabs share the identity', idD1 === idA && idD2 === idA, `${idD1} / ${idD2} vs ${idA}`)
    const freshSeqs = await waitFor('concurrent tabs new offers', () => {
      const fresh = offersFor(idA).filter(s => !beforeSeqs.has(s))
      return fresh.length >= 2 && new Set(fresh).size >= 2 ? fresh : null
    })
    const allSeqsNow = offersFor(idA)
    check(
      'P2b concurrent allocations never reuse a sequence',
      new Set(allSeqsNow).size === allSeqsNow.length,
      `fresh=${freshSeqs} all=${allSeqsNow}`,
    )
    await pageD1.close().catch(() => {})
    await pageD2.close().catch(() => {})
  }
  await pageC.close().catch(() => {})
  await pageB.close().catch(() => {})
  // Deterministic precondition for P3/P4: every other tab is really
  // gone (a lingering tab would keep an open counters-DB connection
  // and block selective deletion until its versionchange handler
  // fires; surface a failed close here instead of hanging later).
  console.log(`[step] pages after closes: ${ctx.pages().length} urls=${JSON.stringify(ctx.pages().map(p => p.url()))}`)
  for (const p of [...ctx.pages()]) {
    if (p !== pageA) {
      try { await p.close() } catch (e) { console.log(`[step] extra close failed url=${p.url()} err=${e.message}`) }
    }
  }
  await waitFor(`only tab A remains open (pages=${ctx.pages().length})`, async () => (ctx.pages().length === 1 ? true : null))

  // ---- P3: counters DB selectively cleared -> rotate (localStorage marker) ----
  console.log('[step] P3 navigating tab A to /health')
  await pageA.goto(`http://127.0.0.1:${PORT}/health`, { timeout: 20000 })
  console.log('[step] P3 deleting counters database')
  const deletedCounters = await deleteCountersDb(pageA)
  check('P3 counters database deleted while tab identity survives', deletedCounters === true, String(deletedCounters))
  await pageA.goto(audienceUrl)
  const idA2 = await waitFor('rotated identity after counters reset', async () => {
    const v = await readClientId(pageA)
    return v && v !== idA ? v : null
  })
  check('P3 tab rotates identity after counters-only reset (localStorage marker)', !!idA2, `${idA} -> ${idA2}`)
  await waitFor('rotated identity first offer', () => offersFor(idA2).length >= 1)
  check('P3 rotated identity starts its sequence at 1', offersFor(idA2)[0] === 1, `seqs=${offersFor(idA2)}`)

  // ---- P4: counters DB + both sync markers gone -> marker DB alone rotates ----
  console.log('[step] P4 navigating tab A to /health')
  await pageA.goto(`http://127.0.0.1:${PORT}/health`, { timeout: 20000 })
  console.log('[step] P4 deleting counters database')
  await pageA.evaluate((markerKey) => {
    localStorage.removeItem(markerKey)
    sessionStorage.removeItem(markerKey)
  }, markerKeyFor(idA2))
  const prepped = await deleteCountersDb(pageA)
  check('P4 counters deleted and sync markers removed', prepped === true, String(prepped))
  await pageA.goto(audienceUrl)
  const idA3 = await waitFor('rotated identity via marker database', async () => {
    const v = await readClientId(pageA)
    return v && v !== idA2 ? v : null
  })
  check('P4 marker database alone triggers rotation', !!idA3, `${idA2} -> ${idA3}`)
  await waitFor('marker-db-rotated identity first offer', () => offersFor(idA3).length >= 1)
  check('P4 marker-db-rotated identity starts at sequence 1', offersFor(idA3)[0] === 1, `seqs=${offersFor(idA3)}`)

  console.log('[step] P5 setup')
  // ---- P5: EVERY marker write fails -> fail closed, relay works ----
  {
    const pageE = await ctx.newPage()
    pageE.on('pageerror', e => console.log(`[pageE pageerror] ${e.message}`))
    await pageE.addInitScript(() => {
      const origSetItem = Storage.prototype.setItem
      Storage.prototype.setItem = function (key, value) {
        if (String(key).includes('negotiation-history')) {
          throw new Error('history marker write blocked (test)')
        }
        return origSetItem.call(this, key, value)
      }
      const origOpen = IDBFactory.prototype.open
      IDBFactory.prototype.open = function (name, version) {
        if (String(name).includes('negotiation-history')) {
          const req = {
            result: null,
            error: new Error('history db blocked (test)'),
            onsuccess: null,
            onerror: null,
            onupgradeneeded: null,
            onblocked: null,
          }
          setTimeout(() => { if (req.onerror) req.onerror() }, 0)
          return req
        }
        return origOpen.call(this, name, version)
      }
    })
    await pageE.goto(audienceUrl)
    const idE = await waitFor('tab E clientId', () => readClientId(pageE))
    // The relay heartbeat only flows after welcome + startP2p ran; by
    // the time it arrives (heartbeat interval), any (buggy) offer
    // mint attempt is long settled — no timing sleep is used as proof.
    await waitFor('tab E relay heartbeat at host', () => hostMessages.some(
      m => m.type === 'relay' && m.clientId === idE && m.event?.type === 'heartbeat',
    ))
    check(
      'P5 all marker writes failing sends no offer (fail closed)',
      offersFor(idE).length === 0,
      `offers=${offersFor(idE)}`,
    )
    check(
      'P5 relay fallback still delivers heartbeat to host',
      hostMessages.some(m => m.type === 'relay' && m.clientId === idE),
      `clientId=${idE}`,
    )
    await pageE.close().catch(() => {})
  }

  await ctx.close().catch(() => {})
  hostWs.close()
  // Cleanup: delete the test session (must not linger for TTL).
  const delRes = await fetch(`http://127.0.0.1:${PORT}/v1/sessions/${sessionId}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${created.hostToken}` },
  })
  check('cleanup test session deleted', delRes.ok, `status=${delRes.status}`)
}
catch (err) {
  console.error(`E2E ERROR: ${err.stack || err}`)
  check('E2E completed without exception', false, String(err.message || err))
}
finally {
  // Bounded close: a wedged renderer must never hang the harness
  // past its own timeout (orphaned Chromium is worse than a kill).
  if (browser) await Promise.race([
    browser.close().catch(() => {}),
    sleep(15000),
  ])
  if (relay && relay.exitCode === null) {
    relay.kill('SIGKILL')
    await waitFor('relay exit', () => relay.exitCode !== null, 10000, 100).catch(() => {})
  }
  const failed = results.filter(r => !r.ok)
  console.log(`\n=== ${results.length - failed.length}/${results.length} checks passed ===`)
  process.exit(failed.length ? 1 : 0)
}
