(() => {
  // Fixed-bootstrap redirector (runtime-acceptance phase 3).
  //
  // The QR code points at this stable page instead of one specific relay
  // node, so the audience page still loads when the session's primary node
  // is already down. The page probes each candidate relay's
  // /v1/sessions/{id}/join-check endpoint and redirects to the first node
  // that actually holds the session:
  //
  //   bootstrap.html?s=<sessionId>&t=<joinToken>&nodes=<url1>,<url2>
  //
  // Host-side support: set FAN_INTERACTIFY_BOOTSTRAP_URL on the host so the
  // issued join URL uses this page (see fi-transport). Without that env var
  // the QR keeps pointing at the primary node directly, as before.
  const statusEl = document.getElementById('status')
  const params = new URLSearchParams(location.search)
  const sessionId = params.get('s') || ''
  const joinToken = params.get('t') || ''
  const nodes = (params.get('nodes') || '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(Boolean)

  function setStatus(text) {
    if (statusEl) {
      statusEl.textContent = text
    }
  }

  async function probe(base) {
    const controller = typeof AbortController !== 'undefined'
      ? new AbortController()
      : null
    const timer = controller
      ? window.setTimeout(() => controller.abort(), 3000)
      : 0
    try {
      const res = await fetch(
        `${base}/v1/sessions/${encodeURIComponent(sessionId)}/join-check?t=${encodeURIComponent(joinToken)}`,
        {
          cache: 'no-store',
          signal: controller ? controller.signal : undefined,
        },
      )
      return res.ok
    }
    catch {
      return false
    }
    finally {
      if (timer) {
        window.clearTimeout(timer)
      }
    }
  }

  async function main() {
    if (!sessionId || !joinToken || nodes.length === 0) {
      setStatus('連線資訊不完整，請重新掃描直播主提供的 QR Code。')
      return
    }
    for (const base of nodes) {
      setStatus('正在連線…')
      // Sequential probing: node order is host preference order (primary first).

      if (await probe(base)) {
        location.replace(
          `${base}/j/${encodeURIComponent(sessionId)}?t=${encodeURIComponent(joinToken)}`,
        )
        return
      }
    }
    setStatus('目前無法連線到直播。兩台伺服器可能都暫時離線，請稍後再掃描 QR Code。')
  }

  void main()
})()
