# Tauri Desktop E2E (WebdriverIO + official tauri-driver)

Real desktop acceptance for the compiled Tauri Windows app — not a Vite
preview in Chrome. This is a standalone npm project (`tests/desktop/`);
nothing here is shipped in the desktop installer.

## Stack

- **Framework**: WebdriverIO 9 `remote()` driven from a standalone
  sequential journey script (`run-e2e.mjs`, same style as
  `tests/browser/`). We evaluated `@wdio/tauri-service`'s runner first —
  it is the documented path — but its per-command JS injection (console
  wrapping / plugin probes / window-focus executes before every command)
  made each command take seconds and eventually killed the WebView2
  renderer session (`invalid session id` / "Unable to receive message
  from renderer"). Driving the official driver directly is Tauri's
  other documented WebdriverIO route and runs the same journey in
  seconds, stably.
- **Driver**: official cargo `tauri-driver` + Microsoft Edge WebDriver
  matched to the WebView2 *runtime* version. The runner installs
  `tauri-driver` via cargo and downloads the matching EdgeDriver when
  missing (CI pre-installs both). No WebDriver plugin is added to the
  product app, no capabilities are widened, and no paid CrabNebula key
  is needed.

## Isolation

- `FI_USER_DATA_DIR` is forced to a fresh temp directory per run — the
  real `%APPDATA%` data is never touched.
- Two local `fi-relay` processes are spawned by the runner on dedicated
  test ports (default 18787/18788, override with
  `FAN_E2E_RELAY_PORT_A/B`) with random per-run secrets.
  `FAN_INTERACTIFY_RELAY_URLS` points the app only at those nodes; the
  suite never connects to `relay.corn323.com` / `relay2.corn323.com`.
- The journey switches the connection mode to `vps-relay` **before**
  starting the service, so CI never creates a real Cloudflare Quick
  Tunnel. All relays, the driver and the temp data dir are cleaned up
  in `finally`; failures save a screenshot under `artifacts/`.

## Run locally

Prerequisites: Rust stable, Node 24, Microsoft Edge + WebView2.

```powershell
# 1. Build the real binaries. The desktop app MUST be built through the
#    Tauri CLI (--no-bundle): only then are the frontend assets embedded.
#    A plain `cargo build` binary loads the Vite dev URL (127.0.0.1:1420)
#    and the E2E window shows a connection-refused page.
cd desktop
npm ci
npm run tauri build -- --no-bundle
cd ..
cargo build --release -p fi-relay --locked

# 2. Install this test project only, then run
cd tests/desktop
npm ci
npx playwright install chromium   # for the P2P browser-audience stage
npm run e2e
```

Env overrides: `FAN_E2E_APP_BIN`, `FAN_E2E_RELAY_BIN`,
`FAN_E2E_RELAY_PORT_A/B`, `FAN_E2E_DRIVER_PORT`,
`FAN_E2E_KEEP_DATA=1` (keep the temp data dir). `cargo` must be on PATH
(or in `~/.cargo/bin`) for the first-run `tauri-driver` install.

The first run may take a few minutes while the runner installs
`tauri-driver` (cargo) and downloads the matching Edge WebDriver.

## What is automated (`run-e2e.mjs`, 50 checks)

1. Launch: home page, version `2.0.0`, no browser-preview banner, no
   page errors recorded (JS error collector; WebDriver `getLogs`
   invalidates the WebView2 session on this driver stack).
2. Navigation home/settings/waving-items.
3. `vps-p2p` and `vps-relay` options enabled; `vps-relay` selectable.
4. Start service: 3001/3002 listening, audience page, both OBS
   `interactionPage` layers, `/qr.svg`, QR image in UI, both local relay
   nodes healthy.
5. Audience joins via relay (connect credential + WS), motion reaches the
   host device count; waving color/size/swing changes are pushed to the
   connected audience display (one gesture at a time, waiting for each
   relay display frame).
6. Theme + waving + mode persist across a genuine app restart
   (deleteSession kills the app process; a new session relaunches it).
7. Stop service via UI: 3001/3002 released, QR gone.
7b. P2P mode: switch to `vps-p2p`, start service, open the real audience
   page in Playwright Chromium (touch context), verify the audience
   connects over a direct WebRTC DataChannel (status `已連線`, host UI
   shows `P2P 1`), dispatch a deviceorientation event and verify the
   host device count.
8. Title-bar close hides the window while the process/servers stay alive;
   launching the binary again focuses the existing window via the
   single-instance plugin (exactly one app process afterwards).

## Manual-only acceptance (not faked as automated)

The following cannot be driven reliably through WebDriver and must be
checked by hand on a real Windows desktop (record results in the PR):

### System tray

1. Start the service (VPS relay mode against local relays is fine).
2. Click the title-bar close button / window X: window hides, process
   and 3001/3002 stay alive.
3. Left-click the tray icon: main window appears.
4. Launch the exe again: existing window is shown/focused, still one
   process.
5. Tray right-click → 「結束程式」: the app must wait for shutdown
   (tunnel child/tree killed, relay WS closed, 3001/3002 released) and
   then exit. Verify no `fan-interactify-desktop`, `cloudflared` or
   `msedgewebview2` child of the app remains, e.g.:

   ```powershell
   Get-Process fan-interactify-desktop, cloudflared -ErrorAction SilentlyContinue
   netstat -ano | findstr :3001
   ```

### Real Quick Tunnel smoke (never in CI)

1. Start the service in 一般模式 (Quick Tunnel).
2. No CMD/console window flashes for cloudflared (CREATE_NO_WINDOW).
3. A `*.trycloudflare.com` URL appears; the QR code scans/loads.
4. OBS browser source can open the public interaction page.
5. Stop the service: `cloudflared.exe` and all children are gone.
6. Start again: a fresh tunnel comes up with no leftover processes.
7. Tray-quit while the tunnel is online: same no-leftover guarantee.

### Custom waving image import

The import uses the native Windows file picker (`rfd`), which WebDriver
cannot drive reliably. Automated coverage changes preset/color/size/
swing and proves persistence + relay sync; the PNG/WebP picker flow
itself is manual: import a PNG, confirm the preview and audience/OBS
asset update, restart the app, and confirm the custom asset persists
(and that switching back to classic clears it).
