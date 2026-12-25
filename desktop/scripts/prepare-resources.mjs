// Stage runtime resources for the Tauri bundle and verify cloudflared hash.
//
// cloudflared policy: STRICT by default. A packaging build without a
// hash-verified cloudflared MUST fail (Quick Tunnel is a core mode; users
// must not need to download it themselves). The only escape hatch is the
// explicit development-only flag `--allow-missing-cloudflared` (or env
// FAN_ALLOW_MISSING_CLOUDFLARED=1), which still stages the resource
// directories so `cargo build`/`tauri dev` compile-time checks pass.
// Hash mismatch always fails, in every mode.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(desktopDir, '..')

// Pinned hashes must match desktop/scripts/download-cloudflared.mjs (VERSION 2026.12.0).
const EXPECTED_SHA256 = {
  'win32-x64': 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba',
  // NOTE: darwin values here are SHA256 of the EXTRACTED `cloudflared`
  // binary (this script verifies the staged file), while
  // download-cloudflared.mjs verifies the downloaded .tgz archive hash.
  // The two differ; upstream binaries are unchanged (2026.12.0).
  'darwin-x64': '0a36e20797f48bf8db09baa95a99a5f1293ebdc027b46ad9bc82b3166e0d791b',
  'darwin-arm64': '95b34a85e06aa1d11e3b62fc305fa41078f33db0774f9c6ef5a298f52b1ba9dc',
  'linux-x64': '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef',
  'linux-arm64': '113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373',
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name)
    const d = path.join(dst, entry.name)
    if (entry.isDirectory()) {
      copyDir(s, d)
    }
    else if (entry.isFile()) {
      fs.copyFileSync(s, d)
    }
  }
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

const allowMissing = process.argv.includes('--allow-missing-cloudflared')
  || process.env.FAN_ALLOW_MISSING_CLOUDFLARED === '1'
  || process.env.FAN_ALLOW_MISSING_CLOUDFLARED === 'true'

// FAN_CLOUDFLARED_TARGET mirrors download-cloudflared.mjs for cross builds.
const platformKey = process.env.FAN_CLOUDFLARED_TARGET || `${process.platform}-${process.arch}`
const expected = EXPECTED_SHA256[platformKey]
const binName = platformKey.split('-')[0] === 'win32' ? 'cloudflared.exe' : 'cloudflared'

if (!expected) {
  console.error(`[prepare-resources] unsupported platform for cloudflared: ${platformKey}`)
  process.exit(1)
}

// Generate liveStickInteractionPage from the single source interactionPage/
// (same generation as desktop/scripts/build-interaction-page.mjs) so a fresh clone without the
// generated directory can stage resources. The generated dir is gitignored.
const interactionSource = path.join(repoRoot, 'interactionPage')
const liveStickTarget = path.join(repoRoot, 'liveStickInteractionPage')
const interactionFiles = ['index.html', 'obs.css', 'obs.js']
for (const file of interactionFiles) {
  if (!fs.existsSync(path.join(interactionSource, file))) {
    console.error(`[prepare-resources] Missing interaction page source: interactionPage/${file}`)
    process.exit(1)
  }
}
fs.rmSync(liveStickTarget, { recursive: true, force: true })
fs.mkdirSync(liveStickTarget, { recursive: true })
for (const file of interactionFiles) {
  fs.copyFileSync(path.join(interactionSource, file), path.join(liveStickTarget, file))
}

for (const file of [
  'interactive/index.html',
  'interactive/interactive.css',
  'interactive/interactive.js',
  'interactivePage/index.html',
  'interactivePage/obs.css',
  'interactivePage/obs.js',
]) {
  if (!fs.existsSync(path.join(repoRoot, file))) {
    console.error(`[prepare-resources] Missing static page source: ${file}`)
    process.exit(1)
  }
}

copyDir(path.join(repoRoot, 'audience'), path.join(desktopDir, 'resources/public'))
copyDir(path.join(repoRoot, 'liveStickInteractionPage'), path.join(desktopDir, 'resources/interactionPage'))
copyDir(path.join(repoRoot, 'interactive'), path.join(desktopDir, 'resources/interactive'))
copyDir(path.join(repoRoot, 'interactivePage'), path.join(desktopDir, 'resources/interactivePage'))

const binDstDir = path.join(desktopDir, 'resources/bin')
const binDst = path.join(binDstDir, binName)
const binSrc = binDst
fs.mkdirSync(binDstDir, { recursive: true })

if (fs.existsSync(binSrc)) {
  const sha = sha256(binSrc)
  if (sha !== expected) {
    console.error(`[prepare-resources] cloudflared SHA256 mismatch: got ${sha}, expected ${expected} (${platformKey})`)
    process.exit(1)
  }
  console.log(`[prepare-resources] cloudflared verified sha256=${sha.slice(0, 12)}... at ${binDst}`)
}
else if (allowMissing) {
  fs.rmSync(binDst, { force: true })
  console.warn(`[prepare-resources] DEVEL MODE: ${binSrc} missing; Quick Tunnel will be unavailable in this build. Run: node desktop/scripts/download-cloudflared.mjs`)
}
else {
  console.error(`[prepare-resources] cloudflared missing: ${binSrc}.`)
  console.error('[prepare-resources] Packaging requires cloudflared (Quick Tunnel). Run: node desktop/scripts/download-cloudflared.mjs, then re-run prepare-resources.')
  console.error('[prepare-resources] Development-only bypass: node desktop/scripts/prepare-resources.mjs --allow-missing-cloudflared')
  process.exit(1)
}
console.log('[prepare-resources] audience + interactionPage + interactive + interactivePage staged')
