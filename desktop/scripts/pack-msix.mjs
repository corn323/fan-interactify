// Build the Windows MSIX package layout and pack it with the Microsoft
// WinApp CLI, following the official guide:
//   https://learn.microsoft.com/en-us/windows/apps/dev-tools/winapp-cli/guides/tauri
//
// Two signing modes, deliberately distinct (see docs/msix-store.md):
//   default        development-self-signed via `winapp cert generate` +
//                  `winapp pack --cert`. Installable LOCALLY only after the
//                  dev certificate is trusted (`winapp cert install`,
//                  admin). This is NOT a trusted/Microsoft signature and is
//                  NOT submittable to the Store (placeholder identity).
//   --no-sign      unsigned package via `winapp pack --no-sign`, the form
//                  the Microsoft Store re-signs on submission. Still needs
//                  the real Partner Center identity in the manifest before
//                  submission. Not directly installable.
//
// The staged layout mirrors what the NSIS bundle installs (Tauri resources
// are external files next to the exe, resolved via resource_dir() in
// desktop/src-tauri/src/lib.rs `build_paths`):
//   fan-interactify-desktop.exe   (explicit Executable; cloudflared.exe is
//                                  a second exe, so no $targetnametoken$)
//   public/                       audience pages
//   interactionPage/              OBS interaction page
//   bin/cloudflared.exe           pinned, SHA256-verified by staging
//   Assets/                       MSIX tile/store logos
//   Package.appxmanifest
//
// Prerequisites: Node 24, Rust stable, staged cloudflared, and the WinApp
// CLI (`winget install Microsoft.WinAppCli --source winget`). On Windows
// runners `tar` ships with the OS and is used to verify package contents.
//
// Usage:
//   node desktop/scripts/pack-msix.mjs [--skip-build] [--no-sign]
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(desktopDir, '..')
const msixDir = path.join(desktopDir, 'msix')
const manifestPath = path.join(msixDir, 'Package.appxmanifest')
const stagingDir = path.join(desktopDir, 'msix-staging')
const exeName = 'fan-interactify-desktop.exe'
const exePath = path.join(repoRoot, 'target', 'release', exeName)

const args = new Set(process.argv.slice(2))
const skipBuild = args.has('--skip-build')
const noSign = args.has('--no-sign')

function run(cmd, cmdArgs, opts = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { WINAPP_CLI_TELEMETRY_OPTOUT: '1', ...process.env },
    ...opts,
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    console.error(`[pack-msix] FAILED: ${cmd} ${cmdArgs.join(' ')} (exit ${result.status})`)
    process.exit(result.status ?? 1)
  }
  return result
}

function runCapture(cmd, cmdArgs, opts = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    env: { WINAPP_CLI_TELEMETRY_OPTOUT: '1', ...process.env },
    ...opts,
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    console.error(`[pack-msix] FAILED: ${cmd} ${cmdArgs.join(' ')} (exit ${result.status})`)
    console.error(result.stdout ?? '')
    console.error(result.stderr ?? '')
    process.exit(result.status ?? 1)
  }
  return result.stdout ?? ''
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name)
    const d = path.join(dst, entry.name)
    if (entry.isDirectory()) copyDir(s, d)
    else if (entry.isFile()) fs.copyFileSync(s, d)
  }
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

// --- Manifest checks: four-part version sync + placeholder identity warning
if (!fs.existsSync(manifestPath)) {
  console.error(`[pack-msix] manifest missing: ${manifestPath}`)
  process.exit(1)
}
const manifest = fs.readFileSync(manifestPath, 'utf8')
const identityMatch = manifest.match(/<Identity\b[^>]*>/s)?.[0] ?? ''
const attr = (name) => identityMatch.match(new RegExp(`${name}="([^"]+)"`))?.[1]
const identityName = attr('Name')
const publisher = attr('Publisher')
const manifestVersion = attr('Version')
const tauriConf = JSON.parse(fs.readFileSync(path.join(desktopDir, 'src-tauri', 'tauri.conf.json'), 'utf8'))
const expectedVersion = `${tauriConf.version}.0`
if (!identityName || !publisher || !manifestVersion) {
  console.error('[pack-msix] Identity Name/Publisher/Version must all be set in Package.appxmanifest')
  process.exit(1)
}
if (manifestVersion !== expectedVersion) {
  console.error(`[pack-msix] MSIX version ${manifestVersion} != tauri version four-part ${expectedVersion}. Update desktop/msix/Package.appxmanifest.`)
  process.exit(1)
}
const isTemporaryIdentity = /temporary/i.test(identityName) || /temporary/i.test(publisher)
if (isTemporaryIdentity) {
  console.warn('[pack-msix] WARNING: TEMPORARY development identity (not reserved in Partner Center).')
  console.warn('[pack-msix] This package is for local/CI sideload verification ONLY. Replace Identity')
  console.warn('[pack-msix] Name/Publisher with Partner Center values before any Store submission.')
}
console.log(`[pack-msix] identity=${identityName} publisher=${publisher} version=${manifestVersion}`)

// --- WinApp CLI presence (official distribution: winget Microsoft.WinAppCli)
try {
  runCapture('winapp', ['--version'])
}
catch {
  console.error('[pack-msix] `winapp` CLI not found. Install with:')
  console.error('  winget install Microsoft.WinAppCli --source winget')
  process.exit(1)
}
console.log('[pack-msix] winapp CLI found')

// --- Stage resources (strict cloudflared verification) and build the app
// prepare-resources.mjs is the single staging source of truth for NSIS and
// MSIX alike; it fails hard on a missing/mismatched cloudflared.
run('node', [path.join(desktopDir, 'scripts', 'prepare-resources.mjs')])

if (!skipBuild) {
  run('npm', ['run', 'tauri', 'build', '--', '--no-bundle'], { cwd: desktopDir })
}
if (!fs.existsSync(exePath)) {
  console.error(`[pack-msix] release exe missing: ${exePath}`)
  console.error('[pack-msix] Build it first (npm run tauri build -- --no-bundle in desktop/) or omit --skip-build.')
  process.exit(1)
}

// --- Staging layout (mirrors the NSIS install directory)
fs.rmSync(stagingDir, { recursive: true, force: true })
fs.mkdirSync(stagingDir, { recursive: true })
fs.copyFileSync(exePath, path.join(stagingDir, exeName))
copyDir(path.join(desktopDir, 'resources', 'public'), path.join(stagingDir, 'public'))
copyDir(path.join(desktopDir, 'resources', 'interactionPage'), path.join(stagingDir, 'interactionPage'))
copyDir(path.join(desktopDir, 'resources', 'bin'), path.join(stagingDir, 'bin'))
copyDir(path.join(msixDir, 'Assets'), path.join(stagingDir, 'Assets'))
fs.copyFileSync(manifestPath, path.join(stagingDir, 'Package.appxmanifest'))
fs.copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(stagingDir, 'LICENSE.txt'))

const requiredStaged = [
  exeName,
  'Package.appxmanifest',
  path.join('Assets', 'StoreLogo.png'),
  path.join('Assets', 'Square150x150Logo.png'),
  path.join('Assets', 'Square44x44Logo.png'),
  path.join('Assets', 'Wide310x150Logo.png'),
  path.join('public', 'index.html'),
  path.join('interactionPage', 'index.html'),
  path.join('bin', 'cloudflared.exe'),
]
for (const rel of requiredStaged) {
  if (!fs.existsSync(path.join(stagingDir, rel))) {
    console.error(`[pack-msix] staged file missing: ${rel}`)
    process.exit(1)
  }
}
console.log(`[pack-msix] staging layout ready: ${stagingDir}`)

// --- Pack
const outName = noSign
  ? `Fan-Interactify_${manifestVersion}_x64_UnsignedForStore.msix`
  : `Fan-Interactify_${manifestVersion}_x64_DevSelfSigned.msix`
const outPath = path.join(msixDir, outName)
fs.rmSync(outPath, { force: true })

if (noSign) {
  run('winapp', [
    'pack', stagingDir,
    '--manifest', path.join(stagingDir, 'Package.appxmanifest'),
    '--exe', exeName,
    '--no-sign',
    '--output', outPath,
  ])
}
else {
  const certPath = path.join(msixDir, 'devcert.pfx')
  run('winapp', [
    'cert', 'generate',
    '--manifest', manifestPath,
    '--output', certPath,
    '--if-exists', 'skip',
  ])
  run('winapp', [
    'pack', stagingDir,
    '--manifest', path.join(stagingDir, 'Package.appxmanifest'),
    '--exe', exeName,
    '--cert', certPath,
    '--output', outPath,
  ])
}

// --- Verify package contents (MSIX is a ZIP; `tar` ships with Windows 10+)
if (!fs.existsSync(outPath)) {
  console.error(`[pack-msix] winapp pack did not produce: ${outPath}`)
  process.exit(1)
}
let listing = ''
try {
  listing = runCapture('tar', ['-tf', outPath])
}
catch {
  console.warn('[pack-msix] `tar` unavailable; falling back to PowerShell ZipFile listing')
  listing = runCapture('pwsh', ['-NoProfile', '-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::OpenRead('${outPath.replaceAll("'", "''")}').Entries | ForEach-Object { $_.FullName }`])
}
const entries = listing.split(/\r?\n/).map((s) => s.trim().replaceAll('\\', '/')).filter(Boolean)
const requiredEntries = [
  exeName,
  'Package.appxmanifest',
  'Assets/StoreLogo.png',
  'Assets/Square150x150Logo.png',
  'Assets/Square44x44Logo.png',
  'Assets/Wide310x150Logo.png',
  'public/index.html',
  'interactionPage/index.html',
  'bin/cloudflared.exe',
]
const missing = requiredEntries.filter((e) => !entries.includes(e))
if (missing.length > 0) {
  console.error(`[pack-msix] MSIX missing entries: ${missing.join(', ')}`)
  console.error(`[pack-msix] actual entries:\n${entries.join('\n')}`)
  process.exit(1)
}
console.log(`[pack-msix] verified ${entries.length} entries incl. exe, manifest, Assets, public/, interactionPage/, bin/cloudflared.exe`)

const digest = sha256(outPath)
const size = fs.statSync(outPath).size
console.log(`[pack-msix] mode=${noSign ? 'unsigned (Store re-signs on submission)' : 'DEV SELF-SIGNED (local sideload only, not trusted)'}`)
console.log(`[pack-msix] ${outName} size=${size} sha256=${digest}`)
console.log(`[pack-msix] full path: ${outPath}`)
