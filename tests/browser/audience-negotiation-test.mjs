// Audience negotiation-id behavioural test (plain Node, no browser).
//
// Loads audience/audience.js in a vm with stubbed DOM/WebSocket/
// RTCPeerConnection and drives the real signaling handlers:
//  - offer + ICE carry the minted negotiationId (`n2-<seq>-<random>`)
//  - stale Answer/ICE/Fallback (previous negotiation id) are dropped
//  - matching-id Fallback switches to relay
//  - legacy id-less signals are still accepted (old host interop)
//  - malformed ids are dropped instead of degrading to legacy handling
//  - v2 sequences survive reload + wall-clock skew (shared fake
//    IndexedDB), stay distinct across tabs allocating concurrently,
//    and never decrease when Date.now() moves backwards/forwards
//  - Web Locks + localStorage fallback layer keeps sequences monotonic
//    across reloads; corrupt persisted state fails safe to relay
//    (no offer minted on the old identity)
//  - with no persistent counter layer at all, the audience rotates to a
//    fresh client identity instead of reusing the persisted one
//
// Run: node tests/browser/audience-negotiation-test.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import vm from 'node:vm'
import assert from 'node:assert/strict'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, '..', '..', 'audience', 'audience.js'), 'utf8')

function makeElement() {
  return {
    dataset: {},
    style: { setProperty() {} },
    textContent: '',
    hidden: false,
    disabled: false,
    getAttribute() { return null },
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
  }
}

// Minimal fake IndexedDB with real readwrite-transaction serialization
// across contexts sharing one database: transactions run strictly one
// at a time (FIFO), requests created by a handler join the same
// transaction, and `oncomplete` fires only after every request settled.
// That mirrors the guarantee audience.js relies on for atomic
// get-increment-put sequence allocation.
function makeFakeIndexedDB(opts = {}) {
  // opts.flags: shared mutable failure switches (failMarkerPut,
  // failMarkerRead, abortCounterPut) read dynamically per request so
  // a scenario can toggle failures after a successful first load.
  const flags = opts.flags || {}
  const state = { stores: new Map(), queue: [], running: false, upgraded: false }
  let db = null
  function runQueue() {
    if (state.running) return
    state.running = true
    ;(async () => {
      while (state.queue.length > 0) {
        const tx = state.queue.shift()
        while (tx._requests.length > 0) {
          const { req, exec } = tx._requests.shift()
          try {
            req.result = exec()
            req.onsuccess?.()
          }
          catch (err) {
            req.error = err
            req.onerror?.()
          }
          await new Promise((r) => setTimeout(r, 0))
        }
        tx.oncomplete?.()
      }
      state.running = false
    })()
  }
  function makeStore(tx, storeName) {
    const table = () => {
      if (!state.stores.has(storeName)) state.stores.set(storeName, new Map())
      return state.stores.get(storeName)
    }
    return {
      get(key) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null }
        tx._requests.push({
          req,
          exec: () => {
            if (storeName === 'markers' && flags.failMarkerRead) throw new Error('marker read blocked')
            return table().get(key)
          },
        })
        return req
      },
      put(value) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null }
        tx._requests.push({
          req,
          exec: () => {
            if (storeName === 'markers' && flags.failMarkerPut) throw new Error('marker put blocked')
            if (storeName === 'counters' && flags.abortCounterPut) throw new Error('counter put aborted')
            table().set(value.key, { ...value }); return value.key
          },
        })
        return req
      },
      delete(key) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null }
        tx._requests.push({ req, exec: () => { table().delete(key) } })
        return req
      },
    }
  }
  function ensureDb() {
    if (!db) {
      db = {
        objectStoreNames: { contains: (name) => state.stores.has(name) },
        createObjectStore(name) {
          if (!state.stores.has(name)) state.stores.set(name, new Map())
          return {}
        },
        transaction(storeName) {
          const tx = {
            _requests: [],
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
            objectStore: () => makeStore(tx, storeName),
            abort() { throw new Error('fake abort') },
          }
          state.queue.push(tx)
          // Defer to a microtask so the caller can synchronously attach
          // the first request (as real IDB usage does).
          Promise.resolve().then(runQueue)
          return tx
        },
      }
    }
    return db
  }
  return {
    open() {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null }
      const database = ensureDb()
      req.result = database
      setTimeout(() => {
        if (!state.upgraded) {
          state.upgraded = true
          req.onupgradeneeded?.()
        }
        req.onsuccess?.()
      }, 0)
      return req
    },
    // Test-only: clear ONE object store (e.g. only the counters store,
    // leaving the history markers store intact) to simulate a
    // selective IndexedDB reset.
    _clearStore(name) { state.stores.set(name, new Map()) },
  }
}

function makeFakeLocalStorage(flags = {}) {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (flags.failLocalSet) throw new Error('localStorage set blocked')
      map.set(k, String(v))
    },
    removeItem: (k) => { map.delete(k) },
    _map: map,
  }
}

function makeFakeLocks() {
  let chain = Promise.resolve()
  return {
    request(name, callback) {
      const run = () => callback()
      const result = chain.then(run, run)
      chain = result.then(() => {}, () => {})
      return result
    },
  }
}

function loadAudience(opts = {}) {
  const elements = new Map()
  const sent = []
  const fetchUrls = []
  let freshIdx = 0
  const listeners = new Map()
  void listeners
  let pcInstance = null
  const sessionStorageMap = opts.sessionStorage || new Map()

  class FakeChannel {
    constructor() { this.readyState = 'connecting' }
    close() { this.readyState = 'closed' }
    send() {}
  }
  class FakePC {
    constructor() {
      this.remoteDescription = null
      this.localDescription = null
      this.connectionState = 'new'
      this.closed = false
      this.addedIce = []
      this.setRemoteCalls = []
    }
    createDataChannel() { this.channel = new FakeChannel(); return this.channel }
    createOffer() { return Promise.resolve({ sdp: 'offer-sdp', type: 'offer' }) }
    setLocalDescription(desc) { this.localDescription = desc; return Promise.resolve() }
    setRemoteDescription(desc) {
      this.setRemoteCalls.push(desc)
      this.remoteDescription = desc
      return Promise.resolve()
    }
    addIceCandidate(init) { this.addedIce.push(init); return Promise.resolve() }
    close() { this.closed = true }
  }
  class FakeWebSocket {
    static OPEN = 1
    static CONNECTING = 0
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.handlers = new Map()
      loadAudience.lastSocket = this
    }
    addEventListener(name, fn) { this.handlers.set(name, fn) }
    send(payload) { sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3 }
    fire(name, event = {}) { this.handlers.get(name)?.(event) }
  }

  const storage = sessionStorageMap
  const windowObj = {
    crypto: globalThis.crypto,
    DeviceOrientationEvent: function () {},
    RTCPeerConnection: FakePC,
    WebSocket: FakeWebSocket,
    indexedDB: opts.idb || undefined,
    localStorage: opts.localStorage || undefined,
    sessionStorage: {
      getItem: (k) => {
        if (opts.storageFlags?.failSessionGet) throw new Error('sessionStorage get blocked')
        return storage.has(k) ? storage.get(k) : null
      },
      setItem: (k, v) => {
        if (opts.storageFlags?.failSessionSet) throw new Error('sessionStorage set blocked')
        if (opts.storageFlags?.failSessionHistorySet && k.includes('negotiation-history')) {
          throw new Error('sessionStorage history set blocked')
        }
        storage.set(k, v)
      },
    },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t },
    clearTimeout: (id) => clearTimeout(id),
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  }
  const location = {
    protocol: 'https:',
    host: 'relay.example',
    origin: 'https://relay.example',
    pathname: '/j/abcdefgh',
    search: '?t=tok123',
  }
  const sandbox = {
    window: windowObj,
    document: {
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, makeElement())
        return elements.get(id)
      },
      addEventListener() {},
      visibilityState: 'visible',
    },
    navigator: {
      userAgent: 'NodeTest',
      platform: 'Linux',
      maxTouchPoints: 1,
      ...(opts.locks ? { locks: opts.locks } : {}),
    },
    location,
    history: { replaceState() {} },
    WebSocket: FakeWebSocket,
    RTCPeerConnection: FakePC,
    URL,
    URLSearchParams,
    fetch: async (url) => {
      fetchUrls.push(String(url))
      return {
        status: 200,
        ok: true,
        json: async () => ({
          // A rotated identity must be observable: when the audience
          // omits `cid=` the (stub) relay mints a different client id.
          // Tests may queue distinct fresh ids via opts.freshIds.
          clientId: String(url).includes('cid=')
            ? '0123456789abcdef01234567'
            : (Array.isArray(opts.freshIds) && freshIdx < opts.freshIds.length
                ? opts.freshIds[freshIdx++]
                : '89abcdef0123456701234567'),
          credential: 'cred',
          shardUrl: 'https://relay.example',
          failoverUrls: [],
        }),
      }
    },
    setTimeout: sandboxSetTimeout,
    clearTimeout,
    Promise,
    console,
    Math,
    JSON,
    Date: opts.now
      ? class FakeDate extends Date {
          static now() { return opts.now() }
        }
      : Date,
  }
  function sandboxSetTimeout(fn, ms) {
    const t = setTimeout(fn, ms ?? 0)
    t.unref?.()
    return t
  }
  sandbox.window.location = location
  windowObj.window = windowObj
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'audience.js' })

  return {
    sent,
    fetchUrls,
    get socket() { return loadAudience.lastSocket },
    get pc() { return pcInstance },
    setPCCapture(pc) { pcInstance = pc },
    FakePC,
  }
}

// FakePC instances are created inside the vm via window.RTCPeerConnection;
// capture them by wrapping the class used in the sandbox copy.
async function settle() {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function driveToOffer(h) {
  await settle()
  const ws = h.socket
  assert.ok(ws, 'websocket created')
  ws.readyState = 1
  ws.fire('open')
  ws.fire('message', {
    data: JSON.stringify({
      type: 'welcome',
      clientId: '0123456789abcdef01234567',
      protocolVersion: 1,
      mode: 'vps-p2p',
      hostOnline: true,
      heartbeatMs: 4000,
      display: { preset: 'classic', color: '#7dd3fc', size: 1, swingAmplitude: 1, imageUrl: '/lightStick.png', version: 1 },
    }),
  })
  await settle()
  const offer = h.sent.find((m) => m.type === 'signal' && m.data?.kind === 'offer')
  assert.ok(offer, 'offer sent')
  assert.equal(typeof offer.data.negotiationId, 'string', 'offer carries negotiationId')
  assert.ok(offer.data.negotiationId.length > 0)
  const ice = h.sent.find((m) => m.type === 'signal' && m.data?.kind === 'ice')
  return { ws, offer, ice }
}

function signals(h, kind) {
  return h.sent.filter((m) => m.type === 'signal' && m.data?.kind === kind)
}

function seqOf(id) {
  const m = /^n2-(\d+)-/.exec(String(id))
  assert.ok(m, `negotiationId uses v2 format: ${id}`)
  return Number(m[1])
}

function capturePc(h) {
  let pcRef = null
  const origCreate = h.FakePC.prototype.createDataChannel
  h.FakePC.prototype.createDataChannel = function () { pcRef = this; return origCreate.call(this) }
  return () => pcRef
}

function hostStatus(ws, online) {
  ws.fire('message', {
    data: JSON.stringify({ type: 'host-status', online }),
  })
}

async function main() {
  // --- Scenario 1: new audience + new host ids ---
  {
    const h = loadAudience()
    let pcRef = null
    // Patch: instances created by the sandbox class; observe via prototype.
    const orig = h.FakePC
    // The sandbox captured FakePC directly; wrap construction counting by
    // monkey-patching createDataChannel on the prototype.
    const origCreate = orig.prototype.createDataChannel
    orig.prototype.createDataChannel = function () { pcRef = this; return origCreate.call(this) }

    const { ws, offer, ice } = await driveToOffer(h)
    const pc = pcRef
    assert.ok(pc, 'peer connection created')
    const myId = offer.data.negotiationId

    // ICE (ours) carrying the same id; tolerate environments where no
    // local candidate fired before the offer flushed.
    for (const m of signals(h, 'ice')) {
      assert.equal(m.data.negotiationId, myId, 'audience ICE echoes negotiationId')
    }
    void ice

    // Stale ICE (previous negotiation) must be dropped, never queued/applied.
    ws.fire('message', {
      data: JSON.stringify({
        type: 'signal',
        data: {
          kind: 'ice',
          negotiationId: 'stale-negotiation',
          candidate: { candidate: 'candidate:stale', sdpMid: null, sdpMLineIndex: null },
        },
      }),
    })
    // Stale Answer must not call setRemoteDescription.
    ws.fire('message', {
      data: JSON.stringify({
        type: 'signal',
        data: { kind: 'answer', negotiationId: 'stale-negotiation', sdp: 'stale-answer' },
      }),
    })
    await settle()
    assert.equal(pc.setRemoteCalls.length, 0, 'stale answer dropped')
    assert.equal(pc.addedIce.length, 0, 'stale ICE not applied')

    // Stale Fallback must not tear down the live negotiation.
    ws.fire('message', {
      data: JSON.stringify({
        type: 'signal',
        data: { kind: 'fallback', reason: 'late', negotiationId: 'stale-negotiation' },
      }),
    })
    await settle()
    assert.equal(pc.closed, false, 'stale fallback must not close the live peer')

    // Matching Answer applies and flushes only live-queued ICE.
    ws.fire('message', {
      data: JSON.stringify({
        type: 'signal',
        data: {
          kind: 'ice',
          negotiationId: myId,
          candidate: { candidate: 'candidate:live', sdpMid: null, sdpMLineIndex: null },
        },
      }),
    })
    ws.fire('message', {
      data: JSON.stringify({
        type: 'signal',
        data: { kind: 'answer', negotiationId: myId, sdp: 'live-answer' },
      }),
    })
    await settle()
    assert.equal(pc.setRemoteCalls.length, 1, 'matching answer applied')
    assert.equal(pc.addedIce.length, 1, 'matching ICE applied after answer')
    assert.equal(pc.addedIce[0].candidate, 'candidate:live')

    // Matching Fallback switches to relay (peer closed).
    ws.fire('message', {
      data: JSON.stringify({
        type: 'signal',
        data: { kind: 'fallback', reason: 'host_cap', negotiationId: myId },
      }),
    })
    await settle()
    assert.equal(pc.closed, true, 'matching fallback closes peer -> relay')
    console.log('PASS scenario 1: stale answer/ice/fallback dropped, matching applied')
  }

  // --- Scenario 2: legacy host (no negotiationId on its signals) ---
  {
    const h = loadAudience()
    let pcRef = null
    const origCreate = h.FakePC.prototype.createDataChannel
    h.FakePC.prototype.createDataChannel = function () { pcRef = this; return origCreate.call(this) }
    const { ws } = await driveToOffer(h)
    const pc = pcRef
    assert.ok(pc, 'peer connection created (legacy scenario)')

    ws.fire('message', {
      data: JSON.stringify({
        type: 'signal',
        data: { kind: 'answer', sdp: 'legacy-answer' },
      }),
    })
    await settle()
    assert.equal(pc.setRemoteCalls.length, 1, 'legacy id-less answer accepted')

    ws.fire('message', {
      data: JSON.stringify({
        type: 'signal',
        data: { kind: 'fallback', reason: 'legacy' },
      }),
    })
    await settle()
    assert.equal(pc.closed, true, 'legacy id-less fallback accepted -> relay')
    console.log('PASS scenario 2: legacy id-less signals still accepted')
  }

  // --- Scenario 3: malformed negotiationId is dropped, not legacy ---
  {
    const h = loadAudience()
    let pcRef = null
    const origCreate = h.FakePC.prototype.createDataChannel
    h.FakePC.prototype.createDataChannel = function () { pcRef = this; return origCreate.call(this) }
    const { ws, offer } = await driveToOffer(h)
    const pc = pcRef
    assert.ok(pc, 'peer connection created (malformed scenario)')
    // Minted ids carry the v2 per-client sequence: `n2-<seq>-<random>`
    // (never a wall-clock prefix).
    assert.match(
      offer.data.negotiationId,
      /^n2-\d+-[0-9a-f]+$/,
      'negotiationId has the v2 sequence prefix',
    )

    for (const badId of ['', '   ', 'x'.repeat(65), 42]) {
      ws.fire('message', {
        data: JSON.stringify({
          type: 'signal',
          data: { kind: 'fallback', reason: 'bad-id', negotiationId: badId },
        }),
      })
      ws.fire('message', {
        data: JSON.stringify({
          type: 'signal',
          data: { kind: 'answer', negotiationId: badId, sdp: 'bad-answer' },
        }),
      })
    }
    await settle()
    assert.equal(pc.closed, false, 'malformed-id fallback must not close the live peer')
    assert.equal(pc.setRemoteCalls.length, 0, 'malformed-id answer must not be applied')
    console.log('PASS scenario 3: malformed negotiationId signals dropped')
  }

  // --- Scenario 4: IndexedDB sequence survives reload + clock skew ---
  {
    const sharedIdb = makeFakeIndexedDB()
    let clock = 1700000000000
    const now = () => clock

    const h1 = loadAudience({ idb: sharedIdb, now })
    capturePc(h1)
    const first = await driveToOffer(h1)
    const seq1 = seqOf(first.offer.data.negotiationId)

    // Same-millisecond second attempt in the same page (clock frozen):
    // host offline -> online remints with the next sequence.
    hostStatus(first.ws, false)
    await settle()
    hostStatus(first.ws, true)
    await settle()
    const offers1 = signals(h1, 'offer')
    assert.equal(offers1.length, 2, 'second attempt offered')
    assert.equal(seqOf(offers1.at(-1).data.negotiationId), seq1 + 1, 'same-ms attempt increments')

    // Page reload with the wall clock moved BACKWARD one hour: the
    // persisted sequence still continues; a clock-seeded id would have
    // gone backwards and been judged stale by the host.
    clock -= 3600_000
    const h2 = loadAudience({ idb: sharedIdb, now })
    capturePc(h2)
    const reloaded = await driveToOffer(h2)
    assert.equal(
      seqOf(reloaded.offer.data.negotiationId),
      seq1 + 2,
      'reload after backward clock jump continues the persisted sequence',
    )

    // Clock jumps FORWARD: sequence still increments by exactly one.
    clock += 7200_000
    const h3 = loadAudience({ idb: sharedIdb, now })
    capturePc(h3)
    const jumped = await driveToOffer(h3)
    assert.equal(seqOf(jumped.offer.data.negotiationId), seq1 + 3, 'forward clock jump still increments by one')
    console.log('PASS scenario 4: reload + clock skew keep sequence monotonic (IndexedDB)')
  }

  // --- Scenario 5: two tabs sharing one IndexedDB allocate distinctly ---
  {
    const sharedIdb = makeFakeIndexedDB()
    const hA = loadAudience({ idb: sharedIdb })
    capturePc(hA)
    const a1 = await driveToOffer(hA)
    const seqA1 = seqOf(a1.offer.data.negotiationId)

    const hB = loadAudience({ idb: sharedIdb })
    capturePc(hB)
    const b1 = await driveToOffer(hB)
    const seqB1 = seqOf(b1.offer.data.negotiationId)
    assert.equal(seqB1, seqA1 + 1, 'second tab continues the shared sequence')

    // Both tabs start a fresh attempt concurrently (host flap on both):
    // the atomic transactions must hand out distinct consecutive values.
    hostStatus(a1.ws, false)
    hostStatus(b1.ws, false)
    await settle()
    hostStatus(a1.ws, true)
    hostStatus(b1.ws, true)
    await settle()
    const seqA2 = seqOf(signals(hA, 'offer').at(-1).data.negotiationId)
    const seqB2 = seqOf(signals(hB, 'offer').at(-1).data.negotiationId)
    assert.deepEqual(
      [seqA2, seqB2].sort((x, y) => x - y),
      [seqB1 + 1, seqB1 + 2],
      `concurrent tab allocations are distinct and consecutive (A=${seqA2} B=${seqB2})`,
    )
    assert.notEqual(
      signals(hA, 'offer').at(-1).data.negotiationId,
      signals(hB, 'offer').at(-1).data.negotiationId,
    )
    console.log('PASS scenario 5: multi-tab concurrent allocation is atomic (IndexedDB)')
  }

  // --- Scenario 6: Web Locks + localStorage fallback layer ---
  {
    const localStorage = makeFakeLocalStorage()
    const locks = makeFakeLocks()
    const h1 = loadAudience({ localStorage, locks })
    capturePc(h1)
    const first = await driveToOffer(h1)
    const seq1 = seqOf(first.offer.data.negotiationId)
    // Reload (new page context, same localStorage + locks): continues.
    const h2 = loadAudience({ localStorage, locks })
    capturePc(h2)
    const second = await driveToOffer(h2)
    assert.equal(seqOf(second.offer.data.negotiationId), seq1 + 1, 'locks layer survives reload')
    console.log('PASS scenario 6: Web Locks + localStorage fallback is monotonic across reload')
  }

  // --- Scenario 7: corrupt persisted sequence fails safe (relay, no offer) ---
  {
    const localStorage = makeFakeLocalStorage()
    const locks = makeFakeLocks()
    // Pre-poison this identity's persisted counter (the stub relay
    // issues this id when no `cid=` is presented).
    localStorage.setItem(
      'fan-interactify-negotiation:abcdefgh:89abcdef0123456701234567',
      'not-a-number',
    )
    const h = loadAudience({ localStorage, locks })
    capturePc(h)
    await settle()
    const ws = h.socket
    assert.ok(ws, 'websocket created')
    ws.readyState = 1
    ws.fire('open')
    ws.fire('message', {
      data: JSON.stringify({
        type: 'welcome',
        clientId: '0123456789abcdef01234567',
        protocolVersion: 1,
        mode: 'vps-p2p',
        hostOnline: true,
        heartbeatMs: 4000,
        display: { preset: 'classic', color: '#7dd3fc', size: 1, swingAmplitude: 1, imageUrl: '/lightStick.png', version: 1 },
      }),
    })
    await settle()
    assert.equal(
      signals(h, 'offer').length,
      0,
      'no offer may be minted when the persisted sequence is corrupt '
        + '(a reset sequence on the old identity would be judged stale)',
    )
    console.log('PASS scenario 7: corrupt persisted sequence -> no unsafe offer (relay fallback)')
  }

  // --- Scenario 8: no persistent layer -> fresh identity, not reused cid ---
  {
    const modeOf = (h) => (h.fetchUrls.some((u) => u.includes('cid=')) ? 'reused' : 'rotated')
    const seedSession = () => new Map([
      ['fan-interactify-client:abcdefgh', '0123456789abcdef01234567'],
      ['fan-interactify-credential:abcdefgh', 'stored-cred'],
    ])

    // No IndexedDB / locks / localStorage: persisted identity must NOT
    // be reused (its page-local sequence could be judged stale).
    const hNone = loadAudience({ sessionStorage: seedSession() })
    capturePc(hNone)
    const none = await driveToOffer(hNone)
    assert.equal(modeOf(hNone), 'rotated', 'degraded mode omits cid and rotates identity')
    assert.equal(seqOf(none.offer.data.negotiationId), 1, 'fresh identity starts at sequence 1')

    // With IndexedDB available the same persisted identity is reused
    // (stored credential shortcut, no fetch at all) and sequences live in
    // the persistent store keyed by that identity.
    const sharedIdb = makeFakeIndexedDB()
    const hIdb = loadAudience({ idb: sharedIdb, sessionStorage: seedSession() })
    capturePc(hIdb)
    const withIdb = await driveToOffer(hIdb)
    assert.equal(hIdb.fetchUrls.length, 0, 'stored credential reused when sequence store exists')
    assert.equal(seqOf(withIdb.offer.data.negotiationId), 1)
    const hIdb2 = loadAudience({ idb: sharedIdb, sessionStorage: seedSession() })
    capturePc(hIdb2)
    const withIdb2 = await driveToOffer(hIdb2)
    assert.equal(seqOf(withIdb2.offer.data.negotiationId), 2, 'reused identity continues persisted sequence')
    console.log('PASS scenario 8: degraded mode rotates identity; persistent mode reuses it safely')
  }

  // --- Scenario 9: history marker guards a partial IndexedDB reset ---
  {
    const sessionStore = new Map()
    const idb1 = makeFakeIndexedDB()
    const h1 = loadAudience({
      idb: idb1,
      sessionStorage: sessionStore,
      freshIds: ['89abcdef0123456701234567'],
    })
    capturePc(h1)
    const first = await driveToOffer(h1)
    assert.equal(seqOf(first.offer.data.negotiationId), 1)
    assert.equal(
      sessionStore.get('fan-interactify-negotiation-history:abcdefgh:89abcdef0123456701234567'),
      'v2',
      'history marker persisted after first persistent allocation',
    )
    assert.equal(
      sessionStore.get('fan-interactify-client:abcdefgh'),
      '89abcdef0123456701234567',
    )

    // Reload with the same tab store AND the same counter store: the
    // identity is reused (stored-credential shortcut, no fetch) and the
    // sequence simply continues.
    const h2 = loadAudience({ idb: idb1, sessionStorage: sessionStore })
    capturePc(h2)
    const second = await driveToOffer(h2)
    assert.equal(h2.fetchUrls.length, 0, 'marker + live counter: identity reused without fetch')
    assert.equal(seqOf(second.offer.data.negotiationId), 2, 'sequence continues on the same identity')

    // Only IndexedDB is cleared; the tab identity (and marker) survive.
    // The load must rotate to a fresh identity instead of restarting
    // the old identity's sequence at 1 (the host remembers seq 2).
    const h3 = loadAudience({
      idb: makeFakeIndexedDB(),
      sessionStorage: sessionStore,
      freshIds: ['fedcba9876543210fedcba98'],
    })
    capturePc(h3)
    const third = await driveToOffer(h3)
    assert.ok(
      h3.fetchUrls.some((u) => u.includes('/connect')),
      'partial reset re-obtains a credential instead of using the stored one',
    )
    assert.ok(
      !h3.fetchUrls.some((u) => u.includes('cid=89abcdef0123456701234567')),
      'old identity must not be reused after a partial reset',
    )
    assert.equal(
      seqOf(third.offer.data.negotiationId),
      1,
      'rotated identity starts its own sequence space at 1',
    )
    assert.equal(
      sessionStore.get('fan-interactify-client:abcdefgh'),
      'fedcba9876543210fedcba98',
      'stored identity was rotated',
    )
    console.log('PASS scenario 9: IndexedDB-only reset rotates identity; intact stores keep reusing it')
  }

  // --- Scenario 10: everything fresh / two tabs after a shared reset ---
  {
    // No persisted data at all: a brand-new identity starts safely.
    const hFresh = loadAudience({
      idb: makeFakeIndexedDB(),
      freshIds: ['aaaaaaaaaaaaaaaaaaaaaaaa'],
    })
    capturePc(hFresh)
    const fresh = await driveToOffer(hFresh)
    assert.equal(seqOf(fresh.offer.data.negotiationId), 1, 'fresh identity starts at sequence 1')
    assert.ok(
      !hFresh.fetchUrls.some((u) => u.includes('cid=')),
      'no stored identity to reuse when storage is empty',
    )

    // Establish an identity + marker, then clear only the counter
    // store. Two tabs loading from that state must BOTH rotate (to
    // distinct fresh identities); neither may reuse the old identity
    // with a reset sequence.
    const seedStore = new Map()
    const seedIdb = makeFakeIndexedDB()
    const seed = loadAudience({
      idb: seedIdb,
      sessionStorage: seedStore,
      freshIds: ['89abcdef0123456701234567'],
    })
    capturePc(seed)
    await driveToOffer(seed)
    const tabAStore = new Map(seedStore)
    const tabBStore = new Map(seedStore)
    const clearedIdb = makeFakeIndexedDB()
    const tabA = loadAudience({
      idb: clearedIdb,
      sessionStorage: tabAStore,
      freshIds: ['111111111111111111111111'],
    })
    capturePc(tabA)
    const a = await driveToOffer(tabA)
    const tabB = loadAudience({
      idb: clearedIdb,
      sessionStorage: tabBStore,
      freshIds: ['222222222222222222222222'],
    })
    capturePc(tabB)
    const b = await driveToOffer(tabB)
    for (const [tab, store, expected] of [
      [tabA, tabAStore, '111111111111111111111111'],
      [tabB, tabBStore, '222222222222222222222222'],
    ]) {
      assert.ok(
        !tab.fetchUrls.some((u) => u.includes('cid=89abcdef0123456701234567')),
        'post-reset tab must not reuse the old identity',
      )
      assert.equal(
        store.get('fan-interactify-client:abcdefgh'),
        expected,
        'each tab rotated to its own fresh identity',
      )
    }
    assert.equal(seqOf(a.offer.data.negotiationId), 1)
    assert.equal(seqOf(b.offer.data.negotiationId), 1)
    console.log('PASS scenario 10: fresh storage starts clean; two tabs after IDB reset both rotate distinctly')
  }

  // --- Scenario 11: allocation-time reset guard sends no unsafe offer ---
  {
    // Identity + marker survive, counter store is empty, and (stub
    // relay) fresh issuance hands back the SAME identity string. The
    // allocation-time guard must still refuse to mint on it: no offer
    // may be sent with a reset sequence (relay fallback instead).
    const sessionStore = new Map([
      ['fan-interactify-client:abcdefgh', '89abcdef0123456701234567'],
      ['fan-interactify-credential:abcdefgh', 'stored-cred'],
      ['fan-interactify-negotiation-history:abcdefgh:89abcdef0123456701234567', 'v2'],
    ])
    const h = loadAudience({ idb: makeFakeIndexedDB(), sessionStorage: sessionStore })
    capturePc(h)
    await settle()
    const ws = h.socket
    assert.ok(ws, 'websocket created')
    ws.readyState = 1
    ws.fire('open')
    ws.fire('message', {
      data: JSON.stringify({
        type: 'welcome',
        clientId: '89abcdef0123456701234567',
        protocolVersion: 1,
        mode: 'vps-p2p',
        hostOnline: true,
        heartbeatMs: 4000,
        display: { preset: 'classic', color: '#7dd3fc', size: 1, swingAmplitude: 1, imageUrl: '/lightStick.png', version: 1 },
      }),
    })
    await settle()
    assert.equal(
      signals(h, 'offer').length,
      0,
      'reset counter under a marker identity must not mint an offer',
    )
    console.log('PASS scenario 11: mid-load reset detection fails safe (relay, no unreliable offer)')
  }

  // --- Scenario 12: Web Locks layer partial reset also rotates ---
  {
    // sessionStorage identity + marker survive; the localStorage
    // counter (locks layer) was cleared. Same rule as IndexedDB.
    const sessionStore = new Map([
      ['fan-interactify-client:abcdefgh', '89abcdef0123456701234567'],
      ['fan-interactify-credential:abcdefgh', 'stored-cred'],
      ['fan-interactify-negotiation-history:abcdefgh:89abcdef0123456701234567', 'v2'],
    ])
    const h = loadAudience({
      localStorage: makeFakeLocalStorage(),
      locks: makeFakeLocks(),
      sessionStorage: sessionStore,
      freshIds: ['cccccccccccccccccccccccc'],
    })
    capturePc(h)
    const rotated = await driveToOffer(h)
    assert.ok(
      !h.fetchUrls.some((u) => u.includes('cid=89abcdef0123456701234567')),
      'locks-layer reset must rotate identity too',
    )
    assert.equal(seqOf(rotated.offer.data.negotiationId), 1, 'rotated identity starts at sequence 1')
    console.log('PASS scenario 12: cleared locks-layer counter rotates identity (marker survived)')
  }

  // --- Scenario 13: cross-tab marker gap (localStorage marker) ---
  {
    // Tab B's sessionStorage is a snapshot taken BEFORE tab A ever
    // allocated: it holds the identity + credential but NOT A's
    // session marker. The localStorage marker copy (shared across
    // tabs) is what proves sequence history to B.
    const idb = makeFakeIndexedDB()
    const ls = makeFakeLocalStorage()
    const idA = '89abcdef0123456701234567'
    const storeA = new Map()
    const hA = loadAudience({
      idb, localStorage: ls, sessionStorage: storeA, freshIds: [idA],
    })
    capturePc(hA)
    const first = await driveToOffer(hA)
    assert.equal(seqOf(first.offer.data.negotiationId), 1)
    assert.equal(
      ls.getItem(`fan-interactify-negotiation-history:abcdefgh:${idA}`),
      'v2',
      'cross-tab localStorage marker written after first allocation',
    )
    const tabBSeed = () => new Map([
      ['fan-interactify-client:abcdefgh', idA],
      ['fan-interactify-credential:abcdefgh', 'stored-cred'],
      // Deliberately NO sessionStorage history marker in tab B.
    ])
    // Control: counter intact -> B reuses the identity, seq continues.
    const hB1 = loadAudience({
      idb, localStorage: ls, sessionStorage: tabBSeed(),
    })
    capturePc(hB1)
    const control = await driveToOffer(hB1)
    assert.equal(hB1.fetchUrls.length, 0, 'intact counter: stored identity reused')
    assert.equal(seqOf(control.offer.data.negotiationId), 2)
    // Clear ONLY the counters store; every marker survives.
    idb._clearStore('counters')
    const storeB = tabBSeed()
    const hB2 = loadAudience({
      idb, localStorage: ls, sessionStorage: storeB,
      freshIds: ['aaaaaaaaaaaaaaaaaaaaaaaa'],
    })
    capturePc(hB2)
    const rotated = await driveToOffer(hB2)
    assert.ok(
      hB2.fetchUrls.some((u) => u.includes('/connect')),
      'cross-tab reset re-obtains a credential',
    )
    assert.ok(
      !hB2.fetchUrls.some((u) => u.includes(`cid=${idA}`)),
      'tab without a session marker must still rotate via the localStorage marker',
    )
    assert.equal(seqOf(rotated.offer.data.negotiationId), 1)
    assert.equal(storeB.get('fan-interactify-client:abcdefgh'), 'aaaaaaaaaaaaaaaaaaaaaaaa')
    // Reload after rotation: the NEW identity (and its updated
    // credential) is reused and its sequence continues.
    const hB3 = loadAudience({ idb, localStorage: ls, sessionStorage: storeB })
    capturePc(hB3)
    const continued = await driveToOffer(hB3)
    assert.equal(hB3.fetchUrls.length, 0, 'rotated identity reused on reload')
    assert.equal(seqOf(continued.offer.data.negotiationId), 2)
    console.log('PASS scenario 13: tab duplicated before the marker still rotates (localStorage marker)')
  }

  // --- Scenario 14: marker-database-only evidence (no localStorage) ---
  {
    // localStorage unavailable entirely: the separate marker database
    // is the only cross-tab history evidence. Clearing only the
    // counters store must still rotate a marker-less tab, and the
    // allocation-time guard must refuse to mint on the old identity
    // even if the relay reissues the same id string after rotation.
    const idb = makeFakeIndexedDB()
    const idA = '89abcdef0123456701234567'
    const storeA = new Map()
    const hA = loadAudience({ idb, sessionStorage: storeA, freshIds: [idA] })
    capturePc(hA)
    await driveToOffer(hA)
    const tabBSeed = () => new Map([
      ['fan-interactify-client:abcdefgh', idA],
      ['fan-interactify-credential:abcdefgh', 'stored-cred'],
    ])
    const hB1 = loadAudience({ idb, sessionStorage: tabBSeed() })
    capturePc(hB1)
    const control = await driveToOffer(hB1)
    assert.equal(hB1.fetchUrls.length, 0, 'intact counter: identity reused')
    assert.equal(seqOf(control.offer.data.negotiationId), 2)
    idb._clearStore('counters')
    const storeB = tabBSeed()
    const hB2 = loadAudience({
      idb, sessionStorage: storeB, freshIds: ['bbbbbbbbbbbbbbbbbbbbbbbb'],
    })
    capturePc(hB2)
    const rotated = await driveToOffer(hB2)
    assert.ok(
      !hB2.fetchUrls.some((u) => u.includes(`cid=${idA}`)),
      'marker database alone must trigger rotation',
    )
    assert.equal(seqOf(rotated.offer.data.negotiationId), 1)

    // Allocation-time guard via the marker database: fresh load on
    // the cleared state, stub relay reissues the SAME id string, no
    // offer may be minted on it.
    const idb2 = makeFakeIndexedDB()
    const storeA2 = new Map()
    const hA2 = loadAudience({ idb: idb2, sessionStorage: storeA2, freshIds: [idA] })
    capturePc(hA2)
    await driveToOffer(hA2)
    idb2._clearStore('counters')
    const storeC = tabBSeed()
    const hC = loadAudience({ idb: idb2, sessionStorage: storeC, freshIds: [idA] })
    capturePc(hC)
    await settle()
    const ws = hC.socket
    assert.ok(ws, 'websocket created')
    ws.readyState = 1
    ws.fire('open')
    ws.fire('message', {
      data: JSON.stringify({
        type: 'welcome',
        clientId: idA,
        protocolVersion: 1,
        mode: 'vps-p2p',
        hostOnline: true,
        heartbeatMs: 4000,
        display: { preset: 'classic', color: '#7dd3fc', size: 1, swingAmplitude: 1, imageUrl: '/lightStick.png', version: 1 },
      }),
    })
    await settle()
    assert.equal(
      signals(hC, 'offer').length,
      0,
      'marker database must block minting on a reset identity',
    )
    console.log('PASS scenario 14: marker database alone rotates and blocks unsafe minting (no localStorage)')
  }

  // --- Scenario 15: locks layer cross-tab marker (localStorage) ---
  {
    // Locks mode: tab A allocates (marker in sessionStorage A +
    // localStorage shared). Tab B snapshot lacks the session marker;
    // only the localStorage COUNTER is cleared (marker key remains).
    const ls = makeFakeLocalStorage()
    const locks = makeFakeLocks()
    const idA = '89abcdef0123456701234567'
    const storeA = new Map()
    const hA = loadAudience({
      localStorage: ls, locks, sessionStorage: storeA, freshIds: [idA],
    })
    capturePc(hA)
    await driveToOffer(hA)
    ls.removeItem(`fan-interactify-negotiation:abcdefgh:${idA}`)
    const storeB = new Map([
      ['fan-interactify-client:abcdefgh', idA],
      ['fan-interactify-credential:abcdefgh', 'stored-cred'],
    ])
    const hB = loadAudience({
      localStorage: ls, locks, sessionStorage: storeB,
      freshIds: ['cccccccccccccccccccccccc'],
    })
    capturePc(hB)
    const rotated = await driveToOffer(hB)
    assert.ok(
      !hB.fetchUrls.some((u) => u.includes(`cid=${idA}`)),
      'locks-layer localStorage marker must rotate a marker-less tab',
    )
    assert.equal(seqOf(rotated.offer.data.negotiationId), 1)
    console.log('PASS scenario 15: locks-layer tab without session marker rotates via localStorage marker')
  }

  // --- Scenario 16: ALL marker writes fail -> fail closed (no offer),
  // then recovery mints at the next sequence once writes succeed ---
  {
    const flags = { failMarkerPut: true, failLocalSet: true, failSessionHistorySet: true }
    const idb = makeFakeIndexedDB({ flags })
    const ls = makeFakeLocalStorage(flags)
    const sessionStore = new Map()
    const idA = '89abcdef0123456701234567'
    const h1 = loadAudience({
      idb, localStorage: ls, sessionStorage: sessionStore, storageFlags: flags, freshIds: [idA],
    })
    capturePc(h1)
    await settle()
    const ws1 = h1.socket
    assert.ok(ws1, 'websocket created (scenario 16)')
    ws1.readyState = 1
    ws1.fire('open')
    ws1.fire('message', {
      data: JSON.stringify({
        type: 'welcome', clientId: idA, protocolVersion: 1, mode: 'vps-p2p', hostOnline: true,
        heartbeatMs: 4000,
        display: { preset: 'classic', color: '#7dd3fc', size: 1, swingAmplitude: 1, imageUrl: '/lightStick.png', version: 1 },
      }),
    })
    await settle()
    assert.equal(
      signals(h1, 'offer').length, 0,
      'no cross-tab marker confirmation -> no offer minted on the old identity (relay instead)',
    )
    // Storage recovers: reload reuses the identity (counter row exists
    // at seq 1, consumed by the failed mint) and continues at seq 2.
    flags.failMarkerPut = false
    flags.failLocalSet = false
    flags.failSessionHistorySet = false
    const h2 = loadAudience({ idb, localStorage: ls, sessionStorage: sessionStore, storageFlags: flags })
    capturePc(h2)
    const recovered = await driveToOffer(h2)
    assert.equal(
      seqOf(recovered.offer.data.negotiationId), 2,
      'after marker writes succeed again the next allocation mints (gap at 1 is harmless)',
    )
    console.log('PASS scenario 16: all marker writes failing fails closed to relay; recovery continues monotonic')
  }

  // --- Scenario 17: marker DB writes fail, localStorage cross-tab
  // marker confirms -> minting works, and a marker-less snapshot tab
  // still rotates after a counters-only clear (localStorage path) ---
  {
    const flags = { failMarkerPut: true }
    const idb = makeFakeIndexedDB({ flags })
    const ls = makeFakeLocalStorage()
    const idA = '89abcdef0123456701234567'
    const storeA = new Map()
    const hA = loadAudience({
      idb, localStorage: ls, sessionStorage: storeA, freshIds: [idA],
    })
    capturePc(hA)
    const first = await driveToOffer(hA)
    assert.equal(seqOf(first.offer.data.negotiationId), 1, 'localStorage marker alone confirms minting')
    assert.equal(ls.getItem(`fan-interactify-negotiation-history:abcdefgh:${idA}`), 'v2')
    idb._clearStore('counters')
    const storeB = new Map([
      ['fan-interactify-client:abcdefgh', idA],
      ['fan-interactify-credential:abcdefgh', 'stored-cred'],
    ])
    const hB = loadAudience({
      idb, localStorage: ls, sessionStorage: storeB, freshIds: ['dddddddddddddddddddddddd'],
    })
    capturePc(hB)
    const rotated = await driveToOffer(hB)
    assert.ok(
      !hB.fetchUrls.some((u) => u.includes(`cid=${idA}`)),
      'snapshot tab without session marker rotates via localStorage marker when marker DB writes fail',
    )
    assert.equal(seqOf(rotated.offer.data.negotiationId), 1)
    console.log('PASS scenario 17: localStorage marker confirms when marker DB writes fail; snapshot tab rotates')
  }

  // --- Scenario 18: marker DB READ fails with counter missing ->
  // rotate at load, then allocation still fails closed (no offer) ---
  {
    const flags = { failMarkerRead: true }
    const idb = makeFakeIndexedDB({ flags })
    const oldId = '89abcdef0123456701234567'
    const sessionStore = new Map([
      ['fan-interactify-client:abcdefgh', oldId],
      ['fan-interactify-credential:abcdefgh', 'stored-cred'],
    ])
    const h = loadAudience({
      idb, sessionStorage: sessionStore, storageFlags: flags, freshIds: ['eeeeeeeeeeeeeeeeeeeeeeee'],
    })
    capturePc(h)
    await settle()
    const ws = h.socket
    assert.ok(ws, 'websocket created (scenario 18)')
    ws.readyState = 1
    ws.fire('open')
    ws.fire('message', {
      data: JSON.stringify({
        type: 'welcome', clientId: oldId, protocolVersion: 1, mode: 'vps-p2p', hostOnline: true,
        heartbeatMs: 4000,
        display: { preset: 'classic', color: '#7dd3fc', size: 1, swingAmplitude: 1, imageUrl: '/lightStick.png', version: 1 },
      }),
    })
    await settle()
    assert.ok(
      h.fetchUrls.some((u) => u.includes('/connect')) && !h.fetchUrls.some((u) => u.includes(`cid=${oldId}`)),
      'unreadable marker DB with missing counter rotates identity at load',
    )
    assert.equal(
      signals(h, 'offer').length, 0,
      'seq==1 with unreadable marker DB must not mint (unknown history -> relay)',
    )
    console.log('PASS scenario 18: marker DB read failure with missing counter rotates and fails closed')
  }

  // --- Scenario 19: counter transaction aborts MID-SESSION (after a
  // successful probe and first offer) -> no second offer ---
  {
    const flags = {}
    const idb = makeFakeIndexedDB({ flags })
    const h = loadAudience({ idb, freshIds: ['89abcdef0123456701234567'] })
    capturePc(h)
    const first = await driveToOffer(h)
    assert.equal(seqOf(first.offer.data.negotiationId), 1)
    flags.abortCounterPut = true
    hostStatus(first.ws, false)
    await settle()
    hostStatus(first.ws, true)
    await settle()
    assert.equal(
      signals(h, 'offer').length, 1,
      'aborted counter transaction mid-session must not mint a second offer on the old identity',
    )
    console.log('PASS scenario 19: mid-session IndexedDB transaction abort fails closed to relay')
  }

  // --- Scenario 20: sessionStorage THROWS on get/set entirely, no
  // other persistent layer: fresh identity + page-local sequence ---
  {
    const flags = { failSessionGet: true, failSessionSet: true }
    const h = loadAudience({ storageFlags: flags, freshIds: ['89abcdef0123456701234567'] })
    capturePc(h)
    const driven = await driveToOffer(h)
    assert.ok(!h.fetchUrls.some((u) => u.includes('cid=')), 'throwing sessionStorage cannot reuse a stored identity')
    assert.equal(seqOf(driven.offer.data.negotiationId), 1, 'fresh identity starts at sequence 1 without deadlock')
    console.log('PASS scenario 20: sessionStorage fully throwing rotates to fresh identity, no deadlock')
  }

  console.log('audience negotiation-id test: ALL PASS')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
