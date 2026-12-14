import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const binary = path.join(root, 'desktop', 'resources', 'bin', process.platform === 'win32'
  ? 'cloudflared.exe'
  : 'cloudflared')

if (!fs.existsSync(binary)) {
  console.log('cloudflared not found; downloading the verified binary...')
  const result = spawnSync(process.execPath, [
    path.join(root, 'desktop', 'scripts', 'download-cloudflared.mjs'),
  ], {
    stdio: 'inherit',
    cwd: root,
  })
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ ok: true, path: req.url }))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
const port = typeof address === 'object' && address
  ? address.port
  : null
if (!port) {
  throw new Error('Failed to start local test server')
}
console.log(`Local test server listening on 127.0.0.1:${port}`)

const child = spawn(binary, [
  'tunnel',
  '--url',
  `http://127.0.0.1:${port}`,
  '--no-autoupdate',
], {
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})

let output = ''
let finished = false
const timer = setTimeout(() => {
  console.error('Timed out waiting for a trycloudflare.com URL')
  finish(1)
}, 60_000)

function finish(code) {
  if (finished) {
    return
  }
  finished = true
  clearTimeout(timer)
  if (process.platform === 'win32' && child.pid) {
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
  server.close()
  setTimeout(() => process.exit(code), 300)
}

async function verify(publicUrl) {
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    try {
      const response = await fetch(`${publicUrl}/health`, { redirect: 'follow' })
      if (response.ok) {
        console.log(`Cloudflare Quick Tunnel OK: ${publicUrl}`)
        console.log(`Health response: ${await response.text()}`)
        finish(0)
        return
      }
      console.log(`Attempt ${attempt}: HTTP ${response.status}`)
    }
    catch (error) {
      console.log(`Attempt ${attempt}: ${error instanceof Error
        ? error.message
        : String(error)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 1500))
  }
  console.error('Tunnel URL was created but the public health check failed.')
  finish(1)
}

function onChunk(chunk) {
  const text = chunk.toString('utf8')
  output = `${output}${text}`.slice(-16_384)
  if (!finished && /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.test(output)) {
    const match = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i)
    if (match) {
      console.log(`Public URL detected: ${match[0]}`)
      void verify(match[0].toLowerCase())
    }
  }
}

child.stdout.on('data', onChunk)
child.stderr.on('data', onChunk)
child.on('exit', (code) => {
  if (!finished) {
    console.error(`cloudflared exited with code ${code}`)
    finish(1)
  }
})
child.on('error', (error) => {
  console.error(`cloudflared failed: ${error.message}`)
  finish(1)
})
