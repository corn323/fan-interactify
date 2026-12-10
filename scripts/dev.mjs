import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOST = '127.0.0.1'
const PORT = Number(process.env.FAN_INTERACTIFY_DEV_PORT ?? 3000)
const RENDERER_URL = `http://${HOST}:${PORT}`
const INITIAL_ROUTE = '/settings'
const ELECTRON_START_URL = `${RENDERER_URL}${INITIAL_ROUTE}`

let nuxt = null
let electron = null
let electronStartedAt = 0
let stopping = false

function log(message) {
  console.log(`[dev] ${message}`)
}

function warn(message) {
  console.warn(`[dev] ${message}`)
}

function runStep(script, label) {
  log(label)
  const result = spawnSync(process.execPath, [
    path.join(root, 'scripts', script),
  ], {
    stdio: 'inherit',
    cwd: root,
  })
  if (result.error) {
    console.error(`[dev] ${label} failed: ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`[dev] ${label} failed with exit code ${result.status ?? 1}`)
    process.exit(result.status ?? 1)
  }
}

function ensureCloudflared() {
  log('Checking the SHA256-verified cloudflared binary...')
  const result = spawnSync(process.execPath, [
    path.join(root, 'scripts', 'download-cloudflared.mjs'),
  ], {
    stdio: 'inherit',
    cwd: root,
  })
  if (result.error || result.status !== 0) {
    warn('cloudflared is not available. Electron will still start, but the public tunnel will stay disabled until it is installed.')
    if (result.error) {
      warn(result.error.message)
    }
    return false
  }
  return true
}

function checkPort(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.once('listening', () => {
      server.close(() => resolve())
    })
    server.listen(port, HOST)
  })
}

async function waitForServer(url, timeoutMs = 90_000) {
  const start = Date.now()
  let lastLog = 0
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(url, { redirect: 'manual' })
      if (response.ok || response.status < 500) {
        return true
      }
    }
    catch {
      // Server is not ready yet.
    }
    if (Date.now() - lastLog > 10_000) {
      lastLog = Date.now()
      log(`Waiting for ${url} ...`)
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  return false
}

function killTree(child) {
  if (!child || child.exitCode !== null) {
    return
  }
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', [
        '/pid',
        String(child.pid),
        '/T',
        '/F',
      ], { stdio: 'ignore' })
    }
    else {
      child.kill('SIGTERM')
    }
  }
  catch {
    // The process may already be gone.
  }
}

function stop(code = 0) {
  if (stopping) {
    return
  }
  stopping = true
  log('Stopping Nuxt and Electron...')
  killTree(electron)
  killTree(nuxt)
  setTimeout(() => process.exit(code), 400)
}

process.on('SIGINT', () => stop(0))
process.on('SIGTERM', () => stop(0))
process.on('exit', () => {
  killTree(electron)
  killTree(nuxt)
})

if (!fs.existsSync(path.join(root, 'node_modules', 'nuxt', 'bin', 'nuxt.mjs'))) {
  console.error('[dev] Nuxt is not installed. Run "npm ci" first.')
  process.exit(1)
}

const electronPath = require('electron')

if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) {
  console.error('[dev] Electron binary is missing. Run "npm ci" to install it.')
  process.exit(1)
}

const mainEntry = path.join(root, 'dist-electron', 'main.js')
const preloadEntry = path.join(root, 'dist-electron', 'preload.js')

runStep('build-interaction-page.mjs', 'Building the OBS interaction page...')
runStep('build-electron.mjs', 'Building the Electron main process and preload...')

if (!fs.existsSync(mainEntry) || !fs.existsSync(preloadEntry)) {
  console.error('[dev] Electron build output is missing from dist-electron.')
  process.exit(1)
}

ensureCloudflared()

try {
  await checkPort(PORT)
}
catch (error) {
  const code = error instanceof Error && 'code' in error
    ? String(error.code)
    : 'unknown'
  if (code === 'EADDRINUSE') {
    console.error(`[dev] Port ${PORT} is already in use. Close the program using it, then run "npm run dev" again.`)
  }
  else {
    console.error(`[dev] Cannot bind ${HOST}:${PORT}: ${error instanceof Error
      ? error.message
      : String(error)}`)
  }
  process.exit(1)
}

log(`Electron binary: ${electronPath}`)
log(`Electron main entry: ${mainEntry}`)
log(`Renderer dev URL: ${RENDERER_URL}`)
log(`Electron startup route: ${ELECTRON_START_URL}`)

const nuxtBin = path.join(root, 'node_modules', 'nuxt', 'bin', 'nuxt.mjs')
nuxt = spawn(process.execPath, [
  nuxtBin,
  'dev',
  '--host',
  HOST,
  '--port',
  String(PORT),
], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    NUXT_TELEMETRY_DISABLED: '1',
    NUXT_HOST: HOST,
    NUXT_PORT: String(PORT),
    NITRO_HOST: HOST,
    NITRO_PORT: String(PORT),
  },
})

nuxt.on('error', (error) => {
  console.error(`[dev] Failed to start Nuxt: ${error.message}`)
  stop(1)
})

nuxt.on('exit', (code, signal) => {
  if (!stopping) {
    console.error(`[dev] Nuxt exited unexpectedly (code ${code ?? 'null'}, signal ${signal ?? 'null'}).`)
    stop(code ?? 1)
  }
})

const ready = await waitForServer(RENDERER_URL)
if (!ready) {
  console.error(`[dev] Nuxt did not become ready at ${RENDERER_URL}. Check the Nuxt output above.`)
  stop(1)
}
else {
  const electronEnv = {
    ...process.env,
    ELECTRON_RENDERER_URL: RENDERER_URL,
    ELECTRON_ENABLE_LOGGING: '1',
    FAN_INTERACTIFY_DEV: '1',
  }
  delete electronEnv.ELECTRON_RUN_AS_NODE
  delete electronEnv.NODE_OPTIONS

  log('Starting Electron...')
  electron = spawn(electronPath, [root], {
    cwd: root,
    stdio: 'inherit',
    env: electronEnv,
  })
  electronStartedAt = Date.now()

  electron.on('error', (error) => {
    console.error(`[dev] Failed to spawn Electron: ${error.message}`)
    stop(1)
  })

  electron.on('spawn', () => {
    log(`Electron started with PID ${electron?.pid ?? 'unknown'}`)
  })

  electron.on('exit', (code, signal) => {
    if (stopping) {
      return
    }
    const lifetime = Date.now() - electronStartedAt
    if (code && lifetime < 10_000) {
      console.error(`[dev] Electron exited early with code ${code} (after ${lifetime}ms). See the Electron log above and the app log in userData/logs.`)
    }
    else {
      log(`Electron exited (code ${code ?? 'null'}, signal ${signal ?? 'null'}).`)
    }
    stop(code ?? 0)
  })
}
