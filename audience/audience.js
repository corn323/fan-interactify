(() => {
  // Embedded mode (interactive page): the stick panel carries its own
  // status pill ids so the page header status stays owned by
  // interactive.js. Standalone stick page keeps the legacy ids.
  const statusEl = document.getElementById('stick-status') || document.getElementById('status')
  const statusTextEl = document.getElementById('stick-status-text') || document.getElementById('status-text')
  const permissionEl = document.getElementById('permission')
  const permissionButton = document.getElementById('permission-button')
  const hintEl = document.getElementById('hint')
  const noteEl = document.getElementById('note')
  const stickEl = document.getElementById('stick')

  const TOKEN_STORAGE_KEY = 'fan-interactify-session'
  const CLIENT_STORAGE_KEY = 'fan-interactify-client'
  const CREDENTIAL_STORAGE_KEY = 'fan-interactify-credential'
  const PROTOCOL_VERSION = 1
  const MAX_P2P_ATTEMPTS = 2
  const PEER_TIMEOUT_MS = 12_000
  const STUN_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ]
  const ICE_SERVERS = {
    iceServers: STUN_SERVERS,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  }
  const wsProtocol = location.protocol === 'https:'
    ? 'wss'
    : 'ws'
  const pathMatch = /^\/j\/([\w-]{8,64})\/?$/.exec(location.pathname)
  // Embedded in the interactive page the path is /interactive/, so the
  // session id arrives via the host page's __FI_STICK_SESSION_ID__.
  const vpsSessionId = pathMatch
    ? pathMatch[1]
    : (typeof window.__FI_STICK_SESSION_ID__ === 'string' && window.__FI_STICK_SESSION_ID__
      ? window.__FI_STICK_SESSION_ID__
      : null)
  const isVps = Boolean(vpsSessionId)
  const storageSuffix = vpsSessionId
    ? `:${vpsSessionId}`
    : ''

  function storageGet(key) {
    try {
      return window.sessionStorage.getItem(key)
    }
    catch {
      return null
    }
  }

  function storageSet(key, value) {
    try {
      window.sessionStorage.setItem(key, value)
    }
    catch {
      // Storage may be unavailable in private mode.
    }
  }

  function readSessionToken() {
    // Embedded mode: interactive.js already consumed ?t= (and stripped
    // the query string) and hands the join token over directly.
    if (typeof window.__FI_STICK_TOKEN__ === 'string' && window.__FI_STICK_TOKEN__) {
      storageSet(`${TOKEN_STORAGE_KEY}${storageSuffix}`, window.__FI_STICK_TOKEN__)
      return window.__FI_STICK_TOKEN__
    }
    const fromUrl = new URLSearchParams(location.search).get('t')
    const key = `${TOKEN_STORAGE_KEY}${storageSuffix}`
    if (fromUrl) {
      storageSet(key, fromUrl)
      try {
        history.replaceState(null, '', location.pathname)
      }
      catch {
        // Keep the query string if history cannot be rewritten.
      }
      return fromUrl
    }
    return storageGet(key)
  }

  const sessionToken = readSessionToken()
  const supportsOrientation = typeof window.DeviceOrientationEvent !== 'undefined'
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const canUseSensor = supportsOrientation && navigator.maxTouchPoints > 0
  const needsPermission = isIOS
    && supportsOrientation
    && typeof window.DeviceOrientationEvent.requestPermission === 'function'

  // Two independent lifecycles: the signaling WebSocket and the P2P data path.
  const SIGNAL = {
    IDLE: 'idle',
    CONNECTING: 'connecting',
    OPEN: 'open',
    RECONNECTING: 'reconnecting',
    ENDED: 'ended',
  }
  const DATA = {
    NONE: 'none',
    NEGOTIATING: 'negotiating',
    P2P: 'p2p',
    RELAY: 'relay',
  }

  let signalState = SIGNAL.IDLE
  let dataState = DATA.NONE
  let socket = null
  let reconnectTimer = 0
  let reconnectDelay = 800
  let failedConnects = 0
  let welcomeSeen = false
  let credential = null
  // Cross-node failover (additive): shard host from connect response plus
  // peer relay URLs injected by the join page / welcome. Empty = direct
  // single-node behaviour (same origin only).
  let shardHost = null
  let failoverHosts = []
  let connectAttempt = 0
  let heartbeatTimer = 0
  let heartbeatMs = 4000
  let attached = false
  let sensorSeen = false
  let lastSentAt = 0
  let lastDirection = 0
  let lastGamma = 0
  let targetAngle = 0
  let currentAngle = 0
  let animationFrame = 0
  let swingAmplitude = 1
  let imageFallback = false
  let sessionMode = isVps
    ? 'unknown'
    : 'quick'
  let hostOnline = false
  let peerConnection = null
  let dataChannel = null
  let peerTimer = 0
  let retryTimer = 0
  let p2pAttempts = 0
  let fallbackDone = false
  let pendingFallback = null
  let peerCreated = false
  let iceQueue = []
  let seq = 0
  let terminalClose = false
  let peerToken = 0
  // Wire identity of the live P2P negotiation attempt, minted per attempt
  // and echoed by the host on Answer/ICE/Fallback. Signals carrying a
  // different id belong to a superseded attempt and are dropped, so a
  // delayed packet from an old negotiation can never disturb the live
  // PeerConnection. Legacy peers send no id: those signals are accepted
  // (pre-id behaviour) because staleness cannot be proven without one.
  //
  // v2 identity: `n2-<seq>-<random>`. `seq` is a per-client (per
  // credential identity) strictly increasing sequence allocated from a
  // persistent, cross-tab atomic counter — never from the wall clock, so
  // same-millisecond attempts, reloads, multi-tab races and clock
  // adjustments cannot make a newer attempt look older than a previous
  // one at the host. Allocation layers, in order:
  //   1. IndexedDB readwrite transaction (get+increment+put is atomic
  //      across tabs of the same origin/profile);
  //   2. Web Locks API serializing a localStorage read-modify-write;
  //   3. neither available: monotonicity can only hold within this page
  //      load, so the audience rotates to a fresh client identity for
  //      this load (see connect()/obtainCredential) instead of reusing
  //      the old identity with a reset sequence.
  // Partial-storage reset: the counter store (IndexedDB, layer 1) can
  // be cleared/evicted while the persisted identity (sessionStorage)
  // survives. The counter would then restart at 1 on an identity whose
  // host-side sequence memory already sits far ahead, and every later
  // offer would be judged stale-order. Defence: a per-identity
  // "history marker" is written after the first successful persistent
  // allocation for that identity — to THREE stores, because
  // sessionStorage alone is per-tab (the marker written by tab A is
  // invisible to a tab B duplicated before that write, and window.open
  // copies are snapshots, not live views):
  //   1. sessionStorage (same lifetime as the identity itself);
  //   2. localStorage (shared across tabs of the origin, independent
  //      of the IndexedDB counter store's lifetime);
  //   3. a separate IndexedDB database ('...-history'), so selectively
  //      clearing the counters database — or clearing localStorage —
  //      still leaves a visible marker.
  // A marker visible in ANY store counts as sequence history. At page
  // load, a marker without a live counter means the counter was reset
  // externally, so this load rotates to a fresh client identity
  // instead of reusing the old one (see
  // negotiationPartialResetDetected). As a second line, allocation
  // itself refuses to mint when the counter row is missing but a
  // marker exists (mid-load reset / two-tab race), failing safe to
  // relay rather than sending an unreliable offer. No wall-clock
  // value is ever consulted for ordering.
  //
  // Fail-closed marker confirmation (storage-failure hardening):
  // marker writes are VERIFIED, never assumed. A persistent
  // allocation is mintable only when at least one CROSS-TAB marker
  // copy confirmed for this identity on this allocation —
  // localStorage read-back, or the marker-database transaction
  // completing. The sessionStorage copy is per-tab (opener copies
  // are snapshots), so it is written as same-tab reload evidence but
  // can never be the sole evidence for a cross-tab-safe sequence
  // space: if every cross-tab marker write fails, allocation
  // returns null and the load uses relay rather than minting on the
  // old identity. A seq==1 allocation is additionally re-checked
  // against history visible BEFORE this load writes its own marker
  // (sync markers / marker database), closing the window where the
  // counter is cleared between the pre-transaction peek and the
  // atomic transaction. Marker-database reads that ERROR while the
  // counter is missing count as unknown history — fail toward
  // rotation/refusal, never toward "no marker". When no marker copy
  // can be confirmed and no counter exists, the identity must not be
  // reused at sequence 1; rotation to a fresh identity (host-side
  // sequence memory empty) or relay fallback are the only outcomes.
  // Residual: selectively deleting the counter AND every marker copy
  // while marker reads still succeed is indistinguishable from a
  // brand-new identity in any local-only design; the host's
  // stale-order gate drops such offers instead of corrupting a live
  // negotiation.
  //
  // If allocation fails mid-session (storage becomes unavailable after
  // the probe), no id is minted on the old identity at all: P2P abandons
  // to relay for this session, which needs no sequence.
  // Hosts that predate v2 parse `n2-...` as unordered (its first segment
  // is not numeric) and keep exact-duplicate suppression only; current
  // hosts compare sequences within the v2 space. PROTOCOL_VERSION is
  // unchanged and the field remains the same additive `negotiationId`.
  let currentNegotiationId = null
  let p2pStartInProgress = false
  // Page-local counter, used ONLY in the identity-rotated degraded mode
  // (fresh client identity per page load) where host-side seen-memory
  // for that identity starts empty and page-local monotonicity suffices.
  let inMemoryNegotiationSeq = 0
  let negotiationSeqQueue = Promise.resolve()
  let negotiationDbPromise = null
  let negotiationSeqModePromise = null
  let negotiationLocalStorage = null
  let negotiationIdentityChecked = false
  let negotiationIdentityUnavailable = false
  const NEGOTIATION_IDB_NAME = 'fan-interactify-negotiation'
  const NEGOTIATION_IDB_STORE = 'counters'
  // Separate database on purpose: clearing the counters database must
  // not take the history markers with it.
  const NEGOTIATION_MARKER_IDB_NAME = 'fan-interactify-negotiation-history'
  const NEGOTIATION_MARKER_IDB_STORE = 'markers'
  const NEGOTIATION_SEQ_MAX = 9007199254740991
  const NEGOTIATION_ALLOC_TIMEOUT_MS = 5000

  function negotiationSeqKey(clientId) {
    return `${vpsSessionId}:${clientId}`
  }

  function negotiationLocalSeqKey(clientId) {
    return `fan-interactify-negotiation:${vpsSessionId}:${clientId}`
  }

  // "This identity has allocated persistent sequences before" marker.
  // Written to sessionStorage (with the identity), localStorage
  // (cross-tab), and a separate IndexedDB marker database; seen if ANY
  // copy is present (see the design note at the top of this section).
  function negotiationHistoryKey(clientId) {
    return `fan-interactify-negotiation-history:${vpsSessionId}:${clientId}`
  }

  function negotiationHistorySeen(clientId) {
    if (!clientId) {
      return false
    }
    const key = negotiationHistoryKey(clientId)
    if (storageGet(key) !== null) {
      return true
    }
    const ls = safeLocalStorage()
    if (ls) {
      try {
        if (ls.getItem(key) !== null) {
          return true
        }
      }
      catch { /* marker readability is best-effort per store */ }
    }
    return false
  }

  function safeNegotiationSeq(value) {
    return typeof value === 'number'
      && Number.isSafeInteger(value)
      && value >= 1
      && value <= NEGOTIATION_SEQ_MAX
      ? value
      : null
  }

  function withTimeout(promise, ms) {
    let timer = 0
    const timeout = new Promise((resolve, reject) => {
      timer = window.setTimeout(() => reject(new Error('negotiation_seq_timeout')), ms)
    })
    const raced = Promise.race([promise, timeout])
    // The losing branch must never surface as an unhandled rejection.
    raced.then(() => window.clearTimeout(timer), () => window.clearTimeout(timer))
    promise.then(() => {}, () => {})
    return raced
  }

  function safeLocalStorage() {
    if (negotiationLocalStorage) {
      return negotiationLocalStorage
    }
    try {
      const ls = window.localStorage
      if (!ls || typeof ls.getItem !== 'function' || typeof ls.setItem !== 'function') {
        return null
      }
      ls.setItem('__fan_interactify_probe__', '1')
      ls.removeItem('__fan_interactify_probe__')
      negotiationLocalStorage = ls
      return ls
    }
    catch {
      return null
    }
  }

  function openNegotiationDb() {
    if (negotiationDbPromise) {
      return negotiationDbPromise
    }
    negotiationDbPromise = new Promise((resolve, reject) => {
      const idb = window.indexedDB
      if (!idb || typeof idb.open !== 'function') {
        reject(new Error('indexeddb_unavailable'))
        return
      }
      let req
      try {
        req = idb.open(NEGOTIATION_IDB_NAME, 1)
      }
      catch (err) {
        reject(err)
        return
      }
      req.onupgradeneeded = () => {
        const db = req.result
        if (db && db.objectStoreNames && !db.objectStoreNames.contains(NEGOTIATION_IDB_STORE)) {
          db.createObjectStore(NEGOTIATION_IDB_STORE, { keyPath: 'key' })
        }
      }
      req.onsuccess = () => {
        const db = req.result
        // Another context deleting/upgrading this database must not
        // be blocked indefinitely by this tab's idle open connection:
        // close on versionchange and drop the cached promise so a
        // later allocation reopens against the fresh database.
        db.onversionchange = () => {
          try { db.close() }
          catch { /* already closing */ }
          negotiationDbPromise = null
        }
        resolve(db)
      }
      req.onerror = () => reject(req.error || new Error('indexeddb_open_failed'))
      req.onblocked = () => reject(new Error('indexeddb_blocked'))
    })
    // A failed open must not poison later attempts after the store
    // becomes usable again (e.g. transient private-mode errors).
    negotiationDbPromise.catch(() => {
      negotiationDbPromise = null
    })
    return negotiationDbPromise
  }

  let negotiationMarkerDbPromise = null

  function openNegotiationMarkerDb() {
    if (negotiationMarkerDbPromise) {
      return negotiationMarkerDbPromise
    }
    negotiationMarkerDbPromise = new Promise((resolve, reject) => {
      const idb = window.indexedDB
      if (!idb || typeof idb.open !== 'function') {
        reject(new Error('indexeddb_unavailable'))
        return
      }
      let req
      try {
        req = idb.open(NEGOTIATION_MARKER_IDB_NAME, 1)
      }
      catch (err) {
        reject(err)
        return
      }
      req.onupgradeneeded = () => {
        const db = req.result
        if (db && db.objectStoreNames && !db.objectStoreNames.contains(NEGOTIATION_MARKER_IDB_STORE)) {
          db.createObjectStore(NEGOTIATION_MARKER_IDB_STORE, { keyPath: 'key' })
        }
      }
      req.onsuccess = () => {
        const db = req.result
        db.onversionchange = () => {
          try { db.close() }
          catch { /* already closing */ }
          negotiationMarkerDbPromise = null
        }
        resolve(db)
      }
      req.onerror = () => reject(req.error || new Error('indexeddb_open_failed'))
      req.onblocked = () => reject(new Error('indexeddb_blocked'))
    })
    negotiationMarkerDbPromise.catch(() => {
      negotiationMarkerDbPromise = null
    })
    return negotiationMarkerDbPromise
  }

  // Cross-tab history evidence from the marker database. Rejects on
  // transaction failure; callers on missing-counter paths fail safe
  // toward rotation/refusal (an unreadable marker database is
  // unknown history, never "no marker"). Paths with a live counter
  // do not consult this at all.
  function idbHistoryMarkerSeen(clientId) {
    return openNegotiationMarkerDb().then(db => new Promise((resolve, reject) => {
      let settled = false
      const done = (value) => {
        if (!settled) {
          settled = true
          resolve(value)
        }
      }
      const fail = (err) => {
        if (!settled) {
          settled = true
          reject(err instanceof Error ? err : new Error('indexeddb_failed'))
        }
      }
      try {
        const store = db.transaction(NEGOTIATION_MARKER_IDB_STORE, 'readonly').objectStore(NEGOTIATION_MARKER_IDB_STORE)
        const getReq = store.get(negotiationSeqKey(clientId))
        getReq.onerror = () => fail(getReq.error)
        getReq.onsuccess = () => done(
          getReq.result !== undefined && getReq.result !== null,
        )
      }
      catch (err) {
        fail(err)
      }
    }))
  }

  function idbPutHistoryMarker(clientId) {
    return openNegotiationMarkerDb().then(db => new Promise((resolve, reject) => {
      let settled = false
      const done = () => {
        if (!settled) {
          settled = true
          resolve()
        }
      }
      const fail = (err) => {
        if (!settled) {
          settled = true
          reject(err instanceof Error ? err : new Error('indexeddb_failed'))
        }
      }
      try {
        const tx = db.transaction(NEGOTIATION_MARKER_IDB_STORE, 'readwrite')
        const store = tx.objectStore(NEGOTIATION_MARKER_IDB_STORE)
        const putReq = store.put({ key: negotiationSeqKey(clientId), seen: 1 })
        putReq.onerror = () => fail(putReq.error)
        tx.oncomplete = done
        tx.onerror = () => fail(tx.error)
        tx.onabort = () => fail(tx.error)
      }
      catch (err) {
        fail(err)
      }
    }))
  }

  function storageSetVerified(key, value) {
    try {
      window.sessionStorage.setItem(key, value)
      return window.sessionStorage.getItem(key) === value
    }
    catch {
      return false
    }
  }

  // Record sequence history for an identity in every available marker
  // store, VERIFIED per store. Returns true only when at least one
  // CROSS-TAB copy confirmed (localStorage read-back equal to the
  // written value, or the marker-database transaction completing).
  // The sessionStorage copy is written as same-tab evidence but does
  // not count toward the return value: it is a per-tab snapshot, so
  // another tab (or an opener copy taken earlier) cannot rely on it.
  // Never rejects; callers treat a false return as "no cross-tab
  // history evidence could be established" and fail closed (relay).
  async function negotiationHistoryWrite(clientId) {
    if (!clientId) {
      return false
    }
    const key = negotiationHistoryKey(clientId)
    storageSetVerified(key, 'v2')
    let crossTabConfirmed = false
    const ls = safeLocalStorage()
    if (ls) {
      try {
        ls.setItem(key, 'v2')
        if (ls.getItem(key) === 'v2') {
          crossTabConfirmed = true
        }
      }
      catch { /* storage may be unavailable in private mode */ }
    }
    try {
      await withTimeout(idbPutHistoryMarker(clientId), NEGOTIATION_ALLOC_TIMEOUT_MS)
      crossTabConfirmed = true
    }
    catch { /* marker database unavailable: localStorage copy may still confirm */ }
    return crossTabConfirmed
  }

  // One atomic IndexedDB readwrite transaction: read the persisted
  // sequence for `key`, increment, write back, and resolve only when the
  // transaction completes (the increment is durable before any offer
  // carrying it can be sent). Concurrent tabs serialize their
  // transactions on the same store, so sequences are never reused.
  function idbNextNegotiationSeq(key, clientId) {
    // Pre-transaction reset check anchored on the marker database: a
    // missing counter row with a visible history marker (in any store)
    // means the counters were cleared under a live identity — refuse
    // rather than restarting at 1. The check is a peek, the atomic
    // get-increment-put below is unchanged; the in-transaction guard
    // re-checks the synchronous markers as a second line.
    return (async () => {
      if (clientId) {
        const current = await idbGetNegotiationSeq(key).catch(() => 'unreadable')
        if (current === null || current === 'unreadable') {
          if (negotiationHistorySeen(clientId)) {
            throw new Error('negotiation_seq_reset_detected')
          }
          let markerSeen = false
          try {
            markerSeen = await idbHistoryMarkerSeen(clientId)
          }
          catch {
            // Counter missing/unreadable AND the marker database
            // cannot be read: history is unknown, not absent. Refuse
            // to mint at sequence 1 on this identity (relay fallback).
            throw new Error('negotiation_seq_reset_detected')
          }
          if (markerSeen) {
            throw new Error('negotiation_seq_reset_detected')
          }
        }
      }
      return idbNextNegotiationSeqTxn(key, clientId)
    })()
  }

  function idbNextNegotiationSeqTxn(key, clientId) {
    return openNegotiationDb().then(db => new Promise((resolve, reject) => {
      let settled = false
      const done = (value) => {
        if (!settled) {
          settled = true
          resolve(value)
        }
      }
      const fail = (err) => {
        if (!settled) {
          settled = true
          reject(err instanceof Error ? err : new Error('indexeddb_failed'))
        }
      }
      let tx
      try {
        tx = db.transaction(NEGOTIATION_IDB_STORE, 'readwrite')
        const store = tx.objectStore(NEGOTIATION_IDB_STORE)
        const getReq = store.get(key)
        let nextSeq = null
        getReq.onerror = () => fail(getReq.error)
        getReq.onsuccess = () => {
          const row = getReq.result
          // Partial-reset guard: a missing counter row for an identity
          // whose history marker exists means the store was cleared
          // under a surviving identity. Refuse to restart at 1 — the
          // caller fails safe to relay (no unreliable offer).
          if ((row === undefined || row === null)
            && clientId
            && negotiationHistorySeen(clientId)) {
            fail(new Error('negotiation_seq_reset_detected'))
            try { tx.abort() }
            catch { /* already finishing */ }
            return
          }
          let prev = 0
          if (row !== undefined && row !== null) {
            if (typeof row !== 'object' || !Number.isSafeInteger(row.seq) || row.seq < 0) {
              fail(new Error('negotiation_seq_corrupt'))
              try { tx.abort() }
              catch { /* already finishing */ }
              return
            }
            prev = row.seq
          }
          if (prev >= NEGOTIATION_SEQ_MAX) {
            fail(new Error('negotiation_seq_exhausted'))
            try { tx.abort() }
            catch { /* already finishing */ }
            return
          }
          nextSeq = prev + 1
          const putReq = store.put({ key, seq: nextSeq })
          putReq.onerror = () => fail(putReq.error)
        }
        tx.oncomplete = () => done(nextSeq)
        tx.onerror = () => fail(tx.error)
        tx.onabort = () => fail(tx.error)
      }
      catch (err) {
        fail(err)
      }
    }))
  }

  // Read-only counter lookup (partial-reset detection at page load).
  // Resolves the persisted sequence, or null when the row is missing or
  // unreadable-as-a-sequence; rejects only on transaction failure.
  function idbGetNegotiationSeq(key) {
    return openNegotiationDb().then(db => new Promise((resolve, reject) => {
      let settled = false
      const done = (value) => {
        if (!settled) {
          settled = true
          resolve(value)
        }
      }
      const fail = (err) => {
        if (!settled) {
          settled = true
          reject(err instanceof Error ? err : new Error('indexeddb_failed'))
        }
      }
      try {
        const store = db.transaction(NEGOTIATION_IDB_STORE, 'readonly').objectStore(NEGOTIATION_IDB_STORE)
        const getReq = store.get(key)
        getReq.onerror = () => fail(getReq.error)
        getReq.onsuccess = () => {
          const row = getReq.result
          if (row === undefined || row === null) {
            done(null)
            return
          }
          done(typeof row === 'object' && Number.isSafeInteger(row.seq) && row.seq >= 0 ? row.seq : null)
        }
      }
      catch (err) {
        fail(err)
      }
    }))
  }

  // Web Locks fallback: the lock serializes the localStorage
  // read-modify-write across tabs so two tabs cannot allocate the same
  // sequence. The callback must stay synchronous (localStorage is
  // synchronous), keeping the increment inside the lock's critical
  // section.
  function locksNextNegotiationSeq(clientId) {
    const ls = safeLocalStorage()
    const locks = typeof navigator !== 'undefined' ? navigator.locks : null
    if (!ls || !locks || typeof locks.request !== 'function') {
      return Promise.reject(new Error('locks_unavailable'))
    }
    const lockName = `fan-interactify-negotiation:${negotiationSeqKey(clientId)}`
    return locks.request(lockName, () => {
      const lsKey = negotiationLocalSeqKey(clientId)
      const raw = ls.getItem(lsKey)
      // Same partial-reset guard as the IndexedDB layer: missing
      // counter + surviving history marker => refuse to restart at 1.
      if ((raw === null || raw === undefined || raw === '') && negotiationHistorySeen(clientId)) {
        throw new Error('negotiation_seq_reset_detected')
      }
      let prev = 0
      if (raw !== null && raw !== undefined && raw !== '') {
        if (!/^\d+$/.test(String(raw))) {
          throw new Error('negotiation_seq_corrupt')
        }
        prev = Number(raw)
        if (!Number.isSafeInteger(prev) || prev < 0 || prev >= NEGOTIATION_SEQ_MAX) {
          throw new Error('negotiation_seq_exhausted')
        }
      }
      const next = prev + 1
      ls.setItem(lsKey, String(next))
      return next
    })
  }

  // Probe once per page load which persistent allocation layer works.
  // The IndexedDB probe allocates from a dedicated probe key (harmless:
  // it only proves a readwrite transaction succeeds in this context).
  async function detectNegotiationSeqMode() {
    if (window.indexedDB) {
      try {
        await withTimeout(idbNextNegotiationSeq(`__probe__:${vpsSessionId}`), NEGOTIATION_ALLOC_TIMEOUT_MS)
        return 'idb'
      }
      catch {
        // Fall through to the locks layer.
      }
    }
    const locks = typeof navigator !== 'undefined' ? navigator.locks : null
    if (locks && typeof locks.request === 'function' && safeLocalStorage()) {
      try {
        await withTimeout(
          locks.request('fan-interactify-negotiation-probe', () => {}),
          NEGOTIATION_ALLOC_TIMEOUT_MS,
        )
        return 'locks'
      }
      catch {
        // Fall through to identity-rotated page-local mode.
      }
    }
    return 'none'
  }

  function negotiationSeqMode() {
    if (!negotiationSeqModePromise) {
      negotiationSeqModePromise = detectNegotiationSeqMode()
    }
    return negotiationSeqModePromise
  }

  // Partial-storage-reset detection, decided once per page load before
  // the first credential is acquired: if the persisted identity has
  // sequence history in ANY marker store (see negotiationHistorySeen /
  // idbHistoryMarkerSeen — sessionStorage alone is per-tab, so a tab
  // duplicated before another tab's first allocation must still find
  // the cross-tab markers) but its counter no longer exists in the
  // active allocation layer, the counter store was cleared/evicted
  // under a surviving identity. Reusing that identity would restart
  // sequences at 1 against the host's remembered maximum, so the load
  // must rotate identity. A stored identity with NO history anywhere
  // and no counter row has provably never minted (every persistent
  // allocation writes markers), so reusing it starts safely at 1.
  // No wall-clock comparison is involved; absence of the counter row
  // (or an unreadable one) plus a visible marker is the only signal.
  // Any detection error fails safe toward rotation.
  async function negotiationPartialResetDetected() {
    try {
      const storedId = storageGet(`${CLIENT_STORAGE_KEY}:${vpsSessionId}`)
      if (!storedId) {
        return false
      }
      const mode = await negotiationSeqMode()
      if (mode === 'idb') {
        const current = await withTimeout(
          idbGetNegotiationSeq(negotiationSeqKey(storedId)),
          NEGOTIATION_ALLOC_TIMEOUT_MS,
        ).catch(() => 'unreadable')
        if (current !== null && current !== 'unreadable') {
          return false
        }
        // Counter missing/unreadable: history in ANY marker store
        // (this tab's sessionStorage, the cross-tab localStorage
        // copy, or the marker database — a tab duplicated before the
        // allocating tab wrote its session marker still sees the
        // cross-tab copies) proves the counter was reset under a
        // live identity.
        if (negotiationHistorySeen(storedId)) {
          return true
        }
        // No catch-to-false: a marker-database read error with the
        // counter missing is unknown history, and the outer catch
        // fails safe toward rotation.
        return await idbHistoryMarkerSeen(storedId)
      }
      if (mode === 'locks') {
        const ls = safeLocalStorage()
        if (!ls) {
          return true
        }
        const raw = ls.getItem(negotiationLocalSeqKey(storedId))
        if (raw !== null && raw !== undefined && raw !== '') {
          return false
        }
        // Counter missing: rotate with visible history evidence, or
        // when the marker database cannot even be read (unknown
        // history fails toward rotation via the outer catch; in
        // locks mode IndexedDB may simply be unavailable, in which
        // case rotating a never-minted stored identity once is the
        // safe, cheap outcome and the fresh identity is vetted by
        // its own first allocation's marker confirmation).
        if (negotiationHistorySeen(storedId)) {
          return true
        }
        return await idbHistoryMarkerSeen(storedId)
      }
      // Mode 'none' already forces rotation via the caller.
      return false
    }
    catch {
      return true
    }
  }

  // Decided once per page load, before the first credential is acquired:
  // when no cross-tab persistent counter exists, or when a partial
  // storage reset made the persisted identity's counter untrustworthy,
  // this load must not reuse a persisted client identity whose
  // host-side sequence memory could judge its sequences stale.
  async function negotiationSeqUnavailableForIdentity() {
    if (negotiationIdentityChecked) {
      return negotiationIdentityUnavailable
    }
    negotiationIdentityChecked = true
    try {
      negotiationIdentityUnavailable = (await negotiationSeqMode()) === 'none'
        || (await negotiationPartialResetDetected())
    }
    catch {
      negotiationIdentityUnavailable = true
    }
    return negotiationIdentityUnavailable
  }

  // Serialize allocations within this page (the underlying stores also
  // serialize across tabs). Returns a safe integer sequence, or null
  // when no reliable allocation succeeded — callers must not mint an id
  // seeded from a smaller/reset value on an existing identity.
  function allocateNegotiationSeq(clientId) {
    const run = async () => {
      try {
        const mode = await negotiationSeqMode()
        let seq = null
        if (mode === 'idb') {
          seq = await withTimeout(
            idbNextNegotiationSeq(negotiationSeqKey(clientId), clientId),
            NEGOTIATION_ALLOC_TIMEOUT_MS,
          )
        }
        else if (mode === 'locks') {
          seq = await withTimeout(
            locksNextNegotiationSeq(clientId),
            NEGOTIATION_ALLOC_TIMEOUT_MS,
          )
        }
        else {
          inMemoryNegotiationSeq += 1
          seq = inMemoryNegotiationSeq
        }
        const valid = safeNegotiationSeq(seq)
        if (valid !== null && (mode === 'idb' || mode === 'locks')) {
          if (mode === 'idb' && seq === 1) {
            // Seq==1 means the transaction just created the counter
            // row. If history was visible BEFORE this load writes its
            // own marker — sync markers, or the marker database —
            // the counter must have been cleared after the
            // pre-transaction peek (or under an earlier allocation in
            // this load), and minting at 1 on this identity is
            // unsafe. An unreadable marker database at seq==1 is
            // likewise unknown history. Fail closed (relay); the
            // wasted sequence number is a harmless gap.
            let priorHistory = negotiationHistorySeen(clientId)
            if (!priorHistory) {
              try {
                priorHistory = await idbHistoryMarkerSeen(clientId)
              }
              catch {
                return null
              }
            }
            if (priorHistory) {
              return null
            }
          }
          // Persisted allocation succeeded: record that this identity
          // has sequence history (sessionStorage + localStorage +
          // marker database). Written after the counter increment
          // is durable, so a crash between the two still leaves a live
          // counter (which alone keeps future allocations monotonic);
          // the markers only matter if the counter later disappears.
          // The write must CONFIRM on at least one cross-tab store:
          // without it, a later counter reset is undetectable by
          // other tabs, so this allocation must not be minted on
          // (relay fallback instead). This also covers storage that
          // becomes unavailable mid-session after a successful probe.
          const crossTabConfirmed = await negotiationHistoryWrite(clientId)
          if (!crossTabConfirmed) {
            return null
          }
        }
        return valid
      }
      catch {
        return null
      }
    }
    const result = negotiationSeqQueue.then(run, run)
    negotiationSeqQueue = result.then(() => undefined, () => undefined)
    return result
  }

  async function mintNegotiationId() {
    if (!credential || typeof credential.clientId !== 'string' || !credential.clientId) {
      return null
    }
    const seq = await allocateNegotiationSeq(credential.clientId)
    if (seq === null) {
      return null
    }
    let random = null
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      try {
        random = window.crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      }
      catch {
        random = null
      }
    }
    if (!random) {
      random = Math.floor(Math.random() * 0xffffffff).toString(16)
    }
    const id = `n2-${seq}-${random}`
    return id.length <= 64 ? id : null
  }

  function signalNegotiationId(data) {
    if (!data || typeof data.negotiationId !== 'string') {
      return null
    }
    const id = data.negotiationId.trim()
    return id ? id : null
  }

  function isStaleSignal(data) {
    // Present-but-malformed ids (empty/oversized/non-string) are dropped
    // rather than treated as legacy: only a genuinely absent id (old
    // host) gets legacy apply-to-current behaviour.
    if (data && 'negotiationId' in data) {
      const id = signalNegotiationId(data)
      if (!id || id.length > 64) {
        return true
      }
    }
    const id = signalNegotiationId(data)
    if (!id) {
      return false
    }
    return id !== currentNegotiationId
  }

  function nextSeq() {
    seq += 1
    return seq
  }

  function eventPayload(type, gamma) {
    const event = {
      type,
      seq: nextSeq(),
      ts: Date.now(),
    }
    if (type === 'motion') {
      event.gamma = typeof gamma === 'number'
        ? Math.round(Math.max(-180, Math.min(180, gamma)) * 10) / 10
        : 0
    }
    return event
  }

  function assetUrl(raw) {
    if (!raw || !isVps || !sessionToken) {
      return raw
    }
    try {
      const url = new URL(raw, location.origin)
      if (!url.pathname.startsWith('/v1/sessions/')) {
        return raw
      }
      url.searchParams.set('t', sessionToken)
      // Fetch session assets from the connected shard node when known, so a
      // dead page origin does not break the custom stick image either.
      if (shardHost) {
        const scheme = location.protocol === 'https:'
          ? 'https'
          : 'http'
        return `${scheme}://${shardHost}${url.pathname}${url.search}`
      }
      return `${url.pathname}${url.search}`
    }
    catch {
      return raw
    }
  }

  function applyDisplay(next) {
    if (!next || typeof next !== 'object') {
      return
    }
    swingAmplitude = typeof next.swingAmplitude === 'number'
      ? Math.max(0.4, Math.min(1.8, next.swingAmplitude))
      : 1
    if (stickEl) {
      const imageUrl = assetUrl(next.imageUrl)
      if (typeof imageUrl === 'string' && imageUrl && stickEl.getAttribute('src') !== imageUrl) {
        imageFallback = false
        stickEl.src = imageUrl
      }
      stickEl.style.setProperty('--stick-scale', String(typeof next.size === 'number'
        ? next.size
        : 1))
      if (typeof next.color === 'string') {
        stickEl.style.setProperty('--stick-color', next.color)
      }
    }
  }

  function loadDisplay() {
    if (isVps) {
      return
    }
    fetch('/api/display-settings', { cache: 'no-store' })
      .then(response => response.ok
        ? response.json()
        : null)
      .then(applyDisplay)
      .catch(() => {
        // Keep the default light stick when display settings are unavailable.
      })
  }

  if (stickEl) {
    stickEl.addEventListener('error', () => {
      if (imageFallback) {
        return
      }
      imageFallback = true
      stickEl.src = '/lightStick.png'
    })
  }
  loadDisplay()

  function setStatus(state, text) {
    if (!statusEl || !statusTextEl) {
      return
    }
    statusEl.dataset.state = state
    statusTextEl.textContent = text
  }

  function socketOpen() {
    return socket !== null && socket.readyState === WebSocket.OPEN
  }

  function dataChannelOpen() {
    return dataChannel !== null && dataChannel.readyState === 'open'
  }

  function p2pActive() {
    return dataState === DATA.P2P && dataChannelOpen()
  }

  function sendRaw(payload) {
    if (!socketOpen()) {
      return false
    }
    try {
      socket.send(JSON.stringify(payload))
      return true
    }
    catch {
      return false
    }
  }

  function sendSignal(data) {
    sendRaw({ type: 'signal', data })
  }

  function sendRelay(event) {
    sendRaw({ type: 'relay', event })
  }

  function sendEvent(type, gamma) {
    const event = eventPayload(type, gamma)
    if (dataChannelOpen()) {
      try {
        dataChannel.send(JSON.stringify(event))
        return
      }
      catch {
        // Fall through to the WebSocket path below.
      }
    }
    if (isVps) {
      sendRelay(event)
    }
    else {
      sendRaw(event)
    }
  }

  function relayStatusText() {
    if (sessionMode === 'vps-relay') {
      return '已連線（Relay）'
    }
    return p2pActive()
      ? '已連線'
      : '已連線（Relay 備援）'
  }

  function refreshStatus() {
    if (terminalClose) {
      return
    }
    if (signalState === SIGNAL.OPEN) {
      if (isVps && !hostOnline) {
        setStatus('online', '等待直播主上線')
        return
      }
      setStatus('online', isVps
        ? relayStatusText()
        : '已連線')
      return
    }
    if (signalState === SIGNAL.RECONNECTING || signalState === SIGNAL.CONNECTING) {
      if (p2pActive()) {
        setStatus('online', '已連線（P2P）')
        return
      }
      setStatus('offline', '連線中斷，正在重新連線…')
      return
    }
    if (signalState === SIGNAL.ENDED || terminalClose) {
      return
    }
    setStatus('offline', '連線中斷，正在重新連線…')
  }

  function startHeartbeat() {
    stopHeartbeat()
    heartbeatTimer = window.setInterval(() => {
      sendEvent('heartbeat')
    }, heartbeatMs)
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      window.clearInterval(heartbeatTimer)
      heartbeatTimer = 0
    }
  }

  function clearPeerTimers() {
    if (peerTimer) {
      window.clearTimeout(peerTimer)
      peerTimer = 0
    }
    if (retryTimer) {
      window.clearTimeout(retryTimer)
      retryTimer = 0
    }
  }

  // Closes only the P2P objects. Never touches the signaling socket.
  function closePeer() {
    clearPeerTimers()
    peerToken += 1
    currentNegotiationId = null
    iceQueue = []
    if (dataChannel) {
      try {
        dataChannel.onopen = null
        dataChannel.onclose = null
        dataChannel.onmessage = null
        dataChannel.close()
      }
      catch {
        // Ignore.
      }
      dataChannel = null
    }
    if (peerConnection) {
      try {
        peerConnection.onicecandidate = null
        peerConnection.onconnectionstatechange = null
        peerConnection.close()
      }
      catch {
        // Ignore.
      }
      peerConnection = null
    }
    if (dataState === DATA.P2P || dataState === DATA.NEGOTIATING) {
      dataState = fallbackDone
        ? DATA.RELAY
        : DATA.NONE
    }
    refreshStatus()
  }

  // Single-shot fallback: after this, no new PeerConnection is created until a
  // fresh session welcome resets the guard.
  function switchToRelay(reason, notifyHost) {
    // Diagnostics: negotiation identity is a sequence label only (no
    // token/credential/SDP/ICE content is ever logged).
    console.debug('[fan-interactify] p2p fallback to relay', {
      reason,
      negotiationSeq: currentNegotiationId ? currentNegotiationId.split('-')[1] ?? null : null,
      attempts: p2pAttempts,
    })
    const hadPeer = peerCreated
    // Capture before closePeer() clears it: the fallback must name the
    // negotiation it abandons, so the host cannot apply it to a newer one.
    const negotiationId = currentNegotiationId
    fallbackDone = true
    closePeer()
    dataState = DATA.RELAY
    if (notifyHost && hadPeer) {
      const data = { kind: 'fallback', reason }
      if (negotiationId) {
        data.negotiationId = negotiationId
      }
      if (socketOpen()) {
        sendSignal(data)
      }
      else {
        // Deliver it once the signaling socket is back.
        pendingFallback = data
      }
    }
    refreshStatus()
  }

  function retryOrFallback(reason, token) {
    if (token !== peerToken) {
      return
    }
    if (terminalClose || fallbackDone) {
      return
    }
    if (!isVps || sessionMode !== 'vps-p2p') {
      closePeer()
      dataState = DATA.RELAY
      refreshStatus()
      return
    }
    if (p2pAttempts < MAX_P2P_ATTEMPTS && socketOpen()) {
      p2pAttempts += 1
      closePeer()
      dataState = DATA.NEGOTIATING
      setStatus('connecting', '正在重新建立 P2P 連線…')
      retryTimer = window.setTimeout(() => {
        retryTimer = 0
        void startP2p().catch(() => {})
      }, 600)
      return
    }
    switchToRelay(reason, true)
  }

  function schedulePeerTimeout(token) {
    if (peerTimer) {
      window.clearTimeout(peerTimer)
    }
    peerTimer = window.setTimeout(() => {
      peerTimer = 0
      if (token !== peerToken || p2pActive()) {
        return
      }
      retryOrFallback('p2p_timeout', token)
    }, PEER_TIMEOUT_MS)
  }

  function addRemoteIce(candidate) {
    if (!peerConnection || !candidate || !candidate.candidate) {
      return
    }
    const init = {
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid ?? null,
      sdpMLineIndex: candidate.sdpMLineIndex ?? null,
    }
    if (peerConnection.remoteDescription === null) {
      iceQueue.push(init)
      return
    }
    peerConnection.addIceCandidate(init).catch(() => {})
  }

  function flushIceQueue(pc) {
    const queued = iceQueue
    iceQueue = []
    for (const candidate of queued) {
      if (peerConnection !== pc) {
        return
      }
      pc.addIceCandidate(candidate).catch(() => {})
    }
  }

  async function startP2p() {
    if (!isVps || sessionMode !== 'vps-p2p' || !hostOnline
      || fallbackDone || terminalClose) {
      return
    }
    // Without WebRTC there is nothing to negotiate: go straight to the relay
    // once instead of waiting for a peer timeout that can never fire.
    if (!window.RTCPeerConnection) {
      switchToRelay('webrtc_unsupported', false)
      return
    }
    if (!socketOpen()) {
      return
    }
    if (peerConnection || dataState === DATA.P2P || p2pStartInProgress) {
      return
    }
    p2pStartInProgress = true
    let token = 0
    try {
    closePeer()
    token = ++peerToken
    // One id per attempt: captured by this attempt's closures so ICE and
    // the offer always name this negotiation, even if a later attempt
    // has already replaced `currentNegotiationId`. Allocation is awaited
    // (durable increment first); if no reliable sequence can be allocated
    // for this identity we never mint a clock-seeded id on it — relay is
    // the safe path for this session.
    const negotiationId = await mintNegotiationId()
    if (!negotiationId) {
      console.debug('[fan-interactify] negotiation sequence unavailable; using relay', {
        reason: 'negotiation_seq_unavailable',
        attempts: p2pAttempts,
      })
      switchToRelay('negotiation_seq_unavailable', false)
      return
    }
    if (token !== peerToken || terminalClose || fallbackDone || peerConnection || !socketOpen()) {
      return
    }
    currentNegotiationId = negotiationId
    console.debug('[fan-interactify] p2p negotiation attempt', {
      negotiationSeq: negotiationId.split('-')[1] ?? null,
      attempts: p2pAttempts,
    })
    peerCreated = true
    dataState = DATA.NEGOTIATING
    const pc = new RTCPeerConnection(ICE_SERVERS)
    peerConnection = pc
    const channel = pc.createDataChannel('fan-interactify', { ordered: true })
    dataChannel = channel

    channel.onopen = () => {
      if (token !== peerToken || peerConnection !== pc) {
        return
      }
      dataState = DATA.P2P
      p2pAttempts = 0
      fallbackDone = false
      clearPeerTimers()
      refreshStatus()
      sendEvent('heartbeat')
    }
    channel.onclose = () => {
      if (token !== peerToken || peerConnection !== pc) {
        return
      }
      if (dataState === DATA.P2P) {
        retryOrFallback('datachannel_closed', token)
      }
    }

    pc.onicecandidate = (event) => {
      if (token !== peerToken || !event.candidate) {
        return
      }
      sendSignal({
        kind: 'ice',
        negotiationId,
        candidate: {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        },
      })
    }

    pc.onconnectionstatechange = () => {
      if (token !== peerToken || peerConnection !== pc) {
        return
      }
      if (pc.connectionState === 'connected') {
        if (channel.readyState === 'open' && dataState !== DATA.P2P) {
          dataState = DATA.P2P
          p2pAttempts = 0
          clearPeerTimers()
          refreshStatus()
        }
      }
      else if (pc.connectionState === 'failed') {
        retryOrFallback('p2p_failed', token)
      }
      else if (pc.connectionState === 'disconnected') {
        schedulePeerTimeout(token)
      }
    }

    pc.createOffer()
      .then((offer) => {
        if (token !== peerToken || peerConnection !== pc) {
          return null
        }
        return pc.setLocalDescription(offer).then(() => {
          if (token !== peerToken || peerConnection !== pc) {
            return
          }
          const sdp = pc.localDescription?.sdp ?? offer.sdp
          if (!sdp) {
            throw new Error('empty_offer')
          }
          sendSignal({ kind: 'offer', negotiationId, sdp })
          setStatus('connecting', '正在建立 P2P 連線…')
          schedulePeerTimeout(token)
        })
      })
      .catch(() => {
        retryOrFallback('offer_failed', token)
      })
    }
    catch {
      retryOrFallback('offer_failed', token)
    }
    finally {
      p2pStartInProgress = false
    }
  }

  function handleSignal(data) {
    if (!data || typeof data !== 'object') {
      return
    }
    // Delayed Answer/ICE/Fallback from a superseded attempt: dropping it
    // here is what keeps a stale packet from killing (fallback) or
    // corrupting (answer/ice) the live negotiation.
    if (isStaleSignal(data)) {
      console.debug('[fan-interactify] stale signal dropped', {
        kind: typeof data.kind === 'string' ? data.kind : 'unknown',
        hasNegotiationId: signalNegotiationId(data) !== null,
      })
      return
    }
    if (data.kind === 'fallback') {
      switchToRelay('host_fallback', false)
      return
    }
    const pc = peerConnection
    if (!pc) {
      return
    }
    const token = peerToken
    if (data.kind === 'answer' && typeof data.sdp === 'string') {
      pc.setRemoteDescription({ type: 'answer', sdp: data.sdp })
        .then(() => {
          if (token !== peerToken || peerConnection !== pc) {
            return
          }
          flushIceQueue(pc)
        })
        .catch(() => {
          retryOrFallback('answer_failed', token)
        })
      return
    }
    if (data.kind === 'ice' && data.candidate) {
      addRemoteIce(data.candidate)
    }
  }

  function resetSessionState(message) {
    sessionMode = message.mode === 'vps-relay'
      ? 'vps-relay'
      : 'vps-p2p'
    hostOnline = message.hostOnline === true
    if (typeof message.heartbeatMs === 'number' && message.heartbeatMs >= 1000) {
      heartbeatMs = message.heartbeatMs
    }
    applyDisplay(message.display)
    if (Array.isArray(message.failoverUrls)) {
      noteFailoverUrls(message.failoverUrls)
    }
    startHeartbeat()
    p2pAttempts = 0
    fallbackDone = false
    peerCreated = false
    refreshStatus()
  }

  function handleVpsMessage(message) {
    if (!message || typeof message !== 'object') {
      return
    }
    if (message.type === 'welcome') {
      welcomeSeen = true
      failedConnects = 0
      resetSessionState(message)
      if (pendingFallback) {
        sendSignal(pendingFallback)
        pendingFallback = null
        fallbackDone = true
        dataState = DATA.RELAY
        refreshStatus()
        return
      }
      if (sessionMode === 'vps-p2p' && hostOnline && !p2pActive()) {
        void startP2p().catch(() => {})
      }
      else if (sessionMode === 'vps-relay') {
        dataState = DATA.RELAY
      }
      return
    }
    if (message.type === 'display') {
      applyDisplay(message.display)
      return
    }
    if (message.type === 'relay' && message.event && message.event.type === 'display') {
      applyDisplay(message.event.display)
      return
    }
    if (message.type === 'host-status') {
      hostOnline = message.online === true
      if (!hostOnline) {
        closePeer()
        dataState = DATA.NONE
        fallbackDone = false
        peerCreated = false
        setStatus('online', '等待直播主上線')
        return
      }
      refreshStatus()
      if (sessionMode === 'vps-p2p' && !p2pActive() && !fallbackDone) {
        p2pAttempts = 0
        void startP2p().catch(() => {})
      }
      return
    }
    if (message.type === 'signal') {
      handleSignal(message.data)
      return
    }
    if (message.type === 'error') {
      switchToRelay('server_error', false)
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer || terminalClose) {
      return
    }
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = 0
      void connect()
    }, reconnectDelay)
    reconnectDelay = Math.min(10000, Math.round(reconnectDelay * 1.6))
  }

  function hostFromUrl(raw) {
    try {
      const u = new URL(raw)
      return (u.protocol === 'https:' || u.protocol === 'http:')
        ? u.host
        : null
    }
    catch {
      return null
    }
  }

  function noteFailoverUrls(urls) {
    if (!Array.isArray(urls)) {
      return
    }
    const hosts = urls.map(hostFromUrl).filter(Boolean)
    if (hosts.length > 0) {
      failoverHosts = hosts
    }
  }

  function signalHost() {
    const candidates = []
    if (shardHost) {
      candidates.push(shardHost)
    }
    candidates.push(location.host)
    for (const h of failoverHosts) {
      if (!candidates.includes(h)) {
        candidates.push(h)
      }
    }
    if (Array.isArray(window.__FI_FAILOVER_URLS__)) {
      for (const h of window.__FI_FAILOVER_URLS__.map(hostFromUrl).filter(Boolean)) {
        if (!candidates.includes(h)) {
          candidates.push(h)
        }
      }
    }
    return candidates[connectAttempt % candidates.length]
  }

  // Candidate relay bases for credential issuance, in try-order: the page
  // origin first (the common case), then every failover node we have ever
  // been told about. Refreshing a credential must not depend on the
  // original (possibly dead) primary: any holder node can re-issue.
  function credentialCandidateBases() {
    const scheme = location.protocol === 'https:'
      ? 'https'
      : 'http'
    const bases = []
    const push = (raw) => {
      if (typeof raw !== 'string') {
        return
      }
      const base = raw.trim().replace(/\/+$/, '')
      if (base && !bases.includes(base)) {
        bases.push(base)
      }
    }
    push(location.origin)
    if (shardHost) {
      push(`${scheme}://${shardHost}`)
    }
    if (Array.isArray(window.__FI_FAILOVER_URLS__)) {
      for (const u of window.__FI_FAILOVER_URLS__) {
        push(u)
      }
    }
    for (const h of failoverHosts) {
      push(`${scheme}://${h}`)
    }
    return bases
  }

  // `forceNewIdentity` (negotiation-sequence degraded mode only): do not
  // reuse the persisted client id or its stored credential. The relay
  // issues a fresh client identity when no `cid` is presented, so this
  // page load's page-local negotiation sequences can never be judged
  // stale against a previous load's host-side sequence memory. The old
  // identity's socket has already closed with the previous load (or is
  // absent on first join), so no ghost entry is created by rotating here.
  async function obtainCredential(force, forceNewIdentity) {
    if (!isVps || !vpsSessionId || !sessionToken) {
      return { status: 'invalid' }
    }
    const idKey = `${CLIENT_STORAGE_KEY}:${vpsSessionId}`
    const credentialKey = `${CREDENTIAL_STORAGE_KEY}:${vpsSessionId}`
    const storedId = storageGet(idKey)
    if (!force && !forceNewIdentity) {
      const storedCredential = storageGet(credentialKey)
      if (storedId && storedCredential) {
        return { status: 'ok', clientId: storedId, credential: storedCredential }
      }
    }
    // Reuse the persisted client id so failover/refresh keeps one identity
    // (no ghost entry on the previous node). Only well-formed ids are sent.
    const reuseCid = !forceNewIdentity && storedId && /^[0-9a-f]{24}$/.test(storedId)
      ? storedId
      : null
    let sawInvalid = false
    for (const base of credentialCandidateBases()) {
      let url = `${base}/v1/sessions/${encodeURIComponent(vpsSessionId)}/connect?t=${encodeURIComponent(sessionToken)}`
      if (reuseCid) {
        url += `&cid=${encodeURIComponent(reuseCid)}`
      }
      let response
      try {
        // Bound each attempt so a black-holed primary cannot stall failover.
        const controller = typeof AbortController !== 'undefined'
          ? new AbortController()
          : null
        const timer = controller
          ? window.setTimeout(() => controller.abort(), 4000)
          : 0
        try {
          response = await fetch(url, {
            method: 'POST',
            cache: 'no-store',
            signal: controller ? controller.signal : undefined,
          })
        }
        finally {
          if (timer) {
            window.clearTimeout(timer)
          }
        }
      }
      catch {
        continue // this node unreachable: try the next candidate
      }
      if (response.status === 401 || response.status === 404) {
        // This node does not hold the session (or the token is wrong). Only
        // conclusive once every candidate has answered the same way.
        sawInvalid = true
        continue
      }
      if (!response.ok) {
        continue
      }
      let body
      try {
        body = await response.json()
      }
      catch {
        continue
      }
      if (typeof body.clientId !== 'string' || typeof body.credential !== 'string') {
        continue
      }
      if (body.clientId !== storedId) {
        // Fresh identity (degraded rotation): its sequence space starts
        // empty at the host, so page-local sequences start from 1.
        inMemoryNegotiationSeq = 0
      }
      storageSet(idKey, body.clientId)
      storageSet(credentialKey, body.credential)
      if (typeof body.shardUrl === 'string') {
        shardHost = hostFromUrl(body.shardUrl) || shardHost
      }
      else {
        shardHost = hostFromUrl(base) || shardHost
      }
      noteFailoverUrls(body.failoverUrls)
      return { status: 'ok', clientId: body.clientId, credential: body.credential }
    }
    // Every candidate rejected the token/session, or none answered at all:
    // distinguish "definitively gone" (retrying is harmless but useless)
    // from "temporarily unreachable" only via whether anyone answered 401.
    return sawInvalid
      ? { status: 'invalid' }
      : { status: 'unavailable' }
  }

  function showSessionEnded() {
    setStatus('token', '直播連線已更新')
    if (hintEl) {
      hintEl.textContent = '請重新掃描直播主提供的 QR Code。'
    }
  }

  async function connect() {
    if (!sessionToken) {
      setStatus('token', '請掃描 QR Code 加入')
      return
    }
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return
    }
    if (reconnectTimer) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = 0
    }
    let url
    if (isVps && vpsSessionId) {
      // Repeated failures refresh the credential: the relay may have restarted
      // and invalidated everything it had in memory.
      if (!credential || failedConnects >= 2) {
        // First credential acquisition of this page load decides identity
        // reuse: without a persistent cross-tab negotiation counter we
        // rotate to a fresh identity for this load (see mintNegotiationId).
        // Later refreshes within the same load keep the load's identity.
        const result = !credential
          ? await obtainCredential(false, await negotiationSeqUnavailableForIdentity())
          : await obtainCredential(true, false)
        if (result.status === 'invalid') {
          signalState = SIGNAL.RECONNECTING
          showSessionEnded()
          scheduleReconnect()
          return
        }
        if (result.status !== 'ok') {
          signalState = SIGNAL.RECONNECTING
          scheduleReconnect()
          return
        }
        credential = result
      }
      connectAttempt += 1
      url = `${wsProtocol}://${signalHost()}/signal?session=${encodeURIComponent(vpsSessionId)}&role=client&v=${PROTOCOL_VERSION}&cid=${encodeURIComponent(credential.clientId)}&credential=${encodeURIComponent(credential.credential)}`
    }
    else {
      url = `${wsProtocol}://${location.host}/ws?t=${encodeURIComponent(sessionToken)}`
    }
    if (!needsPermission || attached) {
      setStatus('connecting', '正在連線…')
    }
    signalState = SIGNAL.CONNECTING
    let ws = null
    try {
      ws = new WebSocket(url)
    }
    catch {
      scheduleReconnect()
      return
    }
    socket = ws
    welcomeSeen = false
    ws.addEventListener('open', () => {
      reconnectDelay = 800
      signalState = SIGNAL.OPEN
      if (!isVps) {
        setStatus('online', '已連線')
        startHeartbeat()
        return
      }
      // A DataChannel that survived the outage must not be downgraded by a
      // late WebSocket open event.
      if (p2pActive()) {
        refreshStatus()
      }
    })
    ws.addEventListener('message', (event) => {
      let message = null
      try {
        message = JSON.parse(event.data)
      }
      catch {
        return
      }
      if (isVps) {
        handleVpsMessage(message)
        return
      }
      if (message && message.type === 'display') {
        applyDisplay(message.display)
      }
      else if (message && message.type === 'reconnect' && typeof message.url === 'string') {
        try {
          const next = new URL(message.url)
          if (next.protocol === 'https:') {
            location.replace(next.toString())
          }
        }
        catch {
          // Ignore malformed reconnect URLs.
        }
      }
    })
    ws.addEventListener('close', (event) => {
      if (socket === ws) {
        socket = null
      }
      if (isVps && (event.code === 4000 || event.code === 4004 || event.code === 4001)) {
        terminalClose = true
        signalState = SIGNAL.ENDED
        stopHeartbeat()
        closePeer()
        dataState = DATA.NONE
        const text = event.code === 4001
          ? '此頁已由其他視窗接手。'
          : '直播連線已結束。'
        setStatus('token', text)
        if (hintEl) {
          hintEl.textContent = '請重新掃描直播主提供的 QR Code。'
        }
        return
      }
      // The signaling socket dropped, but an established DataChannel keeps
      // working. Only the WebSocket lifecycle is affected here.
      signalState = SIGNAL.RECONNECTING
      if (!welcomeSeen) {
        failedConnects += 1
      }
      refreshStatus()
      scheduleReconnect()
    })
    ws.addEventListener('error', () => {
      try {
        ws.close()
      }
      catch {
        // Ignore.
      }
    })
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value))
  }

  function effectiveGamma(event) {
    const angle = (window.screen && window.screen.orientation && window.screen.orientation.angle)
      || window.orientation
      || 0
    if (angle === 90) {
      return (event.beta ?? 0) * -1
    }
    if (angle === -90 || angle === 270) {
      return event.beta ?? 0
    }
    return event.gamma ?? 0
  }

  function onOrientation(event) {
    if (event.gamma === null) {
      return
    }
    sensorSeen = true
    if (noteEl) {
      noteEl.hidden = true
    }
    const gamma = clamp(effectiveGamma(event), -90, 90)
    targetAngle = clamp(gamma * 0.62 * swingAmplitude, -40, 40)

    const direction = gamma > 12
      ? 1
      : gamma < -12
        ? -1
        : 0
    const now = Date.now()
    const movedEnough = Math.abs(gamma - lastGamma) >= 4
    const directionChanged = direction !== lastDirection
    if ((directionChanged || movedEnough) && now - lastSentAt >= 100) {
      lastSentAt = now
      lastDirection = direction
      lastGamma = gamma
      sendEvent('motion', gamma)
    }
  }

  function attachSensor() {
    if (attached) {
      return
    }
    attached = true
    window.addEventListener('deviceorientation', onOrientation, { passive: true })
    window.setTimeout(() => {
      if (!sensorSeen && noteEl) {
        noteEl.hidden = false
      }
    }, 4500)
  }

  async function requestPermission() {
    if (!permissionButton) {
      return
    }
    permissionButton.disabled = true
    try {
      const response = await window.DeviceOrientationEvent.requestPermission()
      if (response === 'granted') {
        if (permissionEl) {
          permissionEl.hidden = true
        }
        attachSensor()
        if (hintEl) {
          hintEl.textContent = '把手機拿穩，左右傾斜約 15 度就會開始擺動。'
        }
        void connect()
      }
      else if (hintEl) {
        hintEl.textContent = '未取得方向感測權限。你可以到瀏覽器設定中重新允許此網站使用動作與方向。'
      }
    }
    catch {
      if (hintEl) {
        hintEl.textContent = '無法啟用方向感測器，請確認使用 Safari 開啟並允許動作與方向權限。'
      }
    }
    finally {
      permissionButton.disabled = false
    }
  }

  function animate() {
    currentAngle += (targetAngle - currentAngle) * 0.14
    if (Math.abs(targetAngle - currentAngle) < 0.05) {
      currentAngle = targetAngle
    }
    if (stickEl) {
      stickEl.style.setProperty('--tilt', `${currentAngle.toFixed(2)}deg`)
    }
    animationFrame = window.requestAnimationFrame(animate)
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') {
      if (!canUseSensor || (needsPermission && !attached)) {
        return
      }
      if (!socketOpen()) {
        void connect()
      }
      else {
        sendEvent('heartbeat')
      }
    }
  }

  function onPageHide() {
    stopHeartbeat()
    if (reconnectTimer) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = 0
    }
    if (animationFrame) {
      window.cancelAnimationFrame(animationFrame)
      animationFrame = 0
    }
    if (attached) {
      window.removeEventListener('deviceorientation', onOrientation)
      attached = false
    }
    // Try the DataChannel first, then the WebSocket, whichever still works.
    sendEvent('bye')
    closePeer()
    if (socket) {
      try {
        socket.close()
      }
      catch {
        // Ignore.
      }
      socket = null
    }
  }

  animate()

  if (!sessionToken) {
    setStatus('token', '請掃描 QR Code 加入')
    if (noteEl) {
      noteEl.hidden = true
    }
    if (hintEl) {
      hintEl.textContent = '請使用直播主提供的 QR Code 開啟此頁面。'
    }
    return
  }

  if (!supportsOrientation || !canUseSensor) {
    setStatus('unsupported', '僅支援手機或平板')
    if (noteEl) {
      noteEl.hidden = false
    }
    if (hintEl) {
      hintEl.textContent = '請使用支援方向感測器的手機或平板開啟此頁面。'
    }
  }
  else if (needsPermission) {
    setStatus('permission', '請允許方向感測')
    if (permissionEl) {
      permissionEl.hidden = false
    }
    if (hintEl) {
      hintEl.textContent = '點擊上方按鈕允許方向感測，才能控制螢光棒。'
    }
    if (permissionButton) {
      permissionButton.addEventListener('click', requestPermission)
    }
  }
  else {
    attachSensor()
    void connect()
  }

  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('online', () => {
    if (!canUseSensor || (needsPermission && !attached)) {
      return
    }
    if (!socketOpen()) {
      void connect()
    }
  })
})()
