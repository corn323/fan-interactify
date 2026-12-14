import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const VERSION = '2026.12.0'
const RELEASE = `https://github.com/cloudflare/cloudflared/releases/download/${VERSION}`

const artifacts = {
  'win32-x64': {
    file: 'cloudflared-windows-amd64.exe',
    output: 'cloudflared.exe',
    sha256: 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba',
  },
  'darwin-x64': {
    file: 'cloudflared-darwin-amd64.tgz',
    output: 'cloudflared',
    // Re-pinned 2026-12: upstream re-issued the darwin .tgz assets for
    // 2026.12.0; values verified against the GitHub release asset
    // digests and the extracted binaries (Mach-O arch + version string).
    sha256: '09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7',
    archive: true,
  },
  'darwin-arm64': {
    file: 'cloudflared-darwin-arm64.tgz',
    output: 'cloudflared',
    sha256: '898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60',
    archive: true,
  },
  'linux-x64': {
    file: 'cloudflared-linux-amd64',
    output: 'cloudflared',
    sha256: '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef',
  },
  'linux-arm64': {
    file: 'cloudflared-linux-arm64',
    output: 'cloudflared',
    sha256: '113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373',
  },
}

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const binDir = path.join(desktopDir, 'resources', 'bin')
// FAN_CLOUDFLARED_TARGET (e.g. darwin-x64) selects the artifact for
// cross builds (macOS x64 DMG built on an ARM64 runner, Windows x64
// cloudflared bundled into the Windows ARM64 build because upstream
// publishes no windows-arm64 binary). Default: the build host platform.
const key = process.env.FAN_CLOUDFLARED_TARGET || `${process.platform}-${process.arch}`
const artifact = artifacts[key]

if (!artifact) {
  console.error(`Unsupported platform for cloudflared: ${key}`)
  process.exit(1)
}

fs.mkdirSync(binDir, { recursive: true })

const outputPath = path.join(binDir, artifact.output)
const downloadPath = path.join(binDir, artifact.file)

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

const markerPath = `${outputPath}.build`
const marker = `${VERSION}:${key}`

if (fs.existsSync(outputPath)) {
  if (artifact.archive) {
    if (fs.existsSync(markerPath) && fs.readFileSync(markerPath, 'utf8').trim() === marker) {
      console.log(`cloudflared already verified at ${outputPath}`)
      process.exit(0)
    }
  }
  else if (sha256(outputPath) === artifact.sha256) {
    console.log(`cloudflared already verified at ${outputPath}`)
    process.exit(0)
  }
}

console.log(`Downloading cloudflared ${VERSION} for ${key}...`)
const response = await fetch(`${RELEASE}/${artifact.file}`, {
  headers: { 'user-agent': 'fan-interactify-build' },
  redirect: 'follow',
})
if (!response.ok) {
  throw new Error(`Download failed: HTTP ${response.status}`)
}
const buffer = Buffer.from(await response.arrayBuffer())
fs.writeFileSync(downloadPath, buffer)
const digest = sha256(downloadPath)
if (digest !== artifact.sha256) {
  fs.rmSync(downloadPath, { force: true })
  throw new Error(`SHA256 mismatch for ${artifact.file}: ${digest}`)
}

if (artifact.archive) {
  const extractDir = path.join(binDir, 'extract')
  fs.rmSync(extractDir, { recursive: true, force: true })
  fs.mkdirSync(extractDir, { recursive: true })
  await new Promise((resolve, reject) => {
    const child = spawn('tar', ['-xzf', downloadPath, '-C', extractDir], { stdio: 'inherit' })
    child.on('exit', code => code === 0
      ? resolve()
      : reject(new Error(`tar failed with ${code}`)))
    child.on('error', reject)
  })
  const extracted = path.join(extractDir, 'cloudflared')
  if (!fs.existsSync(extracted)) {
    throw new Error('cloudflared binary not found in archive')
  }
  fs.copyFileSync(extracted, outputPath)
  fs.rmSync(extractDir, { recursive: true, force: true })
  fs.rmSync(downloadPath, { force: true })
  fs.chmodSync(outputPath, 0o755)
  fs.writeFileSync(markerPath, marker)
}
else {
  fs.renameSync(downloadPath, outputPath)
  if (process.platform !== 'win32') {
    fs.chmodSync(outputPath, 0o755)
  }
}

console.log(`cloudflared verified and ready at ${outputPath}`)
