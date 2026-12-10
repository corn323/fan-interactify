import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function run(script) {
  const result = spawnSync(process.execPath, [
    path.join(root, 'scripts', script),
  ], {
    stdio: 'inherit',
    cwd: root,
  })
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

run('build-interaction-page.mjs')
run('build-electron.mjs')

const nuxtBin = path.join(root, 'node_modules', 'nuxt', 'bin', 'nuxt.mjs')
if (!fs.existsSync(nuxtBin)) {
  console.error('Nuxt is not installed. Run npm install first.')
  process.exit(1)
}
if (!fs.existsSync(path.join(root, 'electron', 'bin', process.platform === 'win32'
  ? 'cloudflared.exe'
  : 'cloudflared'))) {
  console.warn('cloudflared is missing. Run "npm run fetch:cloudflared" to enable Cloudflare Quick Tunnel in development.')
}

const nuxt = spawn(process.execPath, [nuxtBin, 'dev'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, NUXT_TELEMETRY_DISABLED: '1' },
})

let electron = null
let stopping = false

function killTree(child) {
  if (!child || child.exitCode !== null) {
    return
  }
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

function stop(code = 0) {
  if (stopping) {
    return
  }
  stopping = true
  killTree(electron)
  killTree(nuxt)
  setTimeout(() => process.exit(code), 300)
}

process.on('SIGINT', () => stop(0))
process.on('SIGTERM', () => stop(0))
process.on('exit', () => {
  killTree(electron)
  killTree(nuxt)
})

async function waitForServer(url, timeoutMs = 90_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(url)
      if (response.ok) {
        return true
      }
    }
    catch {
      // Server is not ready yet.
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  return false
}

nuxt.on('exit', (code) => {
  if (!stopping) {
    console.error(`Nuxt dev server exited with code ${code}`)
    stop(code ?? 1)
  }
})

const ready = await waitForServer('http://127.0.0.1:3000')
if (!ready) {
  console.error('Nuxt dev server did not become ready in time.')
  stop(1)
}
else {
  const electronPath = require('electron')
  electron = spawn(electronPath, ['.'], {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RENDERER_URL: 'http://127.0.0.1:3000',
    },
  })
  electron.on('exit', (code) => {
    if (!stopping) {
      stop(code ?? 0)
    }
  })
}
