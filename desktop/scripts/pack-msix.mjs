// Build the Windows MSIX package layout and pack it with the Microsoft
// WinApp CLI, following the official guide:
//   https://learn.microsoft.com/en-us/windows/apps/dev-tools/winapp-cli/guides/tauri
//
// Two manifests, deliberately distinct identities (see docs/msix-store.md):
//   desktop/msix/Package.appxmanifest      FORMAL Microsoft Store identity
//     (Identity Name corn323.Fan-Interactify, Publisher
//     CN=28872353-F7BD-4081-9A07-F78441E64297, PublisherDisplayName corn323,
//     from Partner Center Product identity). Used ONLY for Store packages.
//   desktop/msix/Package.Dev.appxmanifest  TEMPORARY dev identity
//     (FanInteractifyDevTemporary). Used ONLY for local/CI sideload tests
//     and the test MSIX attached to GitHub Releases. Never submittable.
//
// Signing modes (exactly one of):
//   (default)        dev manifest + development self-signed via
//                    `winapp cert generate` + `winapp pack --cert`.
//                    Installable LOCALLY/CI only after the dev certificate
//                    is trusted. NOT a trusted/Microsoft signature.
//   --no-sign        formal manifest + unsigned (`winapp pack --no-sign`),
//                    the form the Microsoft Store re-signs on submission.
//                    Not directly installable.
//   --store-dev-sign formal manifest + a dev certificate whose subject is
//                    the formal Publisher. LOCAL install / Windows App
//                    Certification Kit smoke test only -- the resulting
//                    package is never the artifact submitted to Partner
//                    Center (submit the --no-sign output instead).
//   --bundle         formal unsigned MSIX bundle containing both the x64
//                    and ARM64 packages (implies --no-sign; both per-arch
//                    release exes must already exist or be built).
//
// Architectures: --arch x64 (default) | arm64. The staged copy of the
// chosen manifest has its ProcessorArchitecture templated to the selected
// arch; a bundle's two manifests therefore differ only in that attribute,
// as Microsoft requires. The main exe's PE machine type is verified
// against the selected arch before packing. For ARM64 the bundled
// cloudflared stays the pinned win32-x64 binary (upstream publishes no
// windows-arm64 build; Windows ARM64 runs it via x64 emulation) -- same
// policy as the Windows ARM64 NSIS build in desktop-platforms.yml.
//
// The staged layout mirrors what the NSIS bundle installs (Tauri resources
// are external files next to the exe, resolved via resource_dir() in
// desktop/src-tauri/src/lib.rs `build_paths`):
//   fan-interactify-desktop.exe   (explicit Executable; cloudflared.exe is
//                                  a second exe, so no $targetnametoken$)
//   public/                       audience pages
//   interactionPage/              waving-stick OBS interaction page
//   interactive/                  live-interaction audience page
//   interactivePage/              live-interaction OBS layer
//   bin/cloudflared.exe           pinned, SHA256-verified by staging
//   Assets/                       MSIX tile/store logos
//   Package.appxmanifest
//   LICENSE.txt / THIRD-PARTY-NOTICES.txt   license + upstream disclosure
//
// Prerequisites: Node 24, Rust stable (+ aarch64-pc-windows-msvc target
// and MSVC ARM64 tools for --arch arm64 unless built on an ARM64 host),
// staged cloudflared, and the WinApp CLI
// (`winget install Microsoft.WinAppCli --source winget`). On Windows
// runners `tar` ships with the OS and is used to verify package contents.
//
// Usage:
//   node desktop/scripts/pack-msix.mjs [--arch x64|arm64] [--skip-build]
//                                      [--no-sign | --store-dev-sign | --bundle]
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(desktopDir, '..')
const msixDir = path.join(desktopDir, 'msix')
const formalManifestPath = path.join(msixDir, 'Package.appxmanifest')
const devManifestPath = path.join(msixDir, 'Package.Dev.appxmanifest')
const exeName = 'fan-interactify-desktop.exe'

// --- Argument parsing -------------------------------------------------------
// Flags are position-aware for --arch/--manifest-style values; unknown flags
// fail loudly instead of being silently ignored.
const rawArgs = process.argv.slice(2)
const flags = new Set()
let requestedArch = 'x64'
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i]
  if (a === '--arch') {
    const v = rawArgs[++i]
    if (!v || !['x64', 'arm64'].includes(v)) {
      console.error(`[pack-msix] --arch must be x64 or arm64 (got: ${v ?? '(missing)'})`)
      process.exit(1)
    }
    requestedArch = v
  } else if (a.startsWith('--')) {
    flags.add(a)
  } else {
    console.error(`[pack-msix] unexpected argument: ${a}`)
    process.exit(1)
  }
}
const skipBuild = flags.has('--skip-build')
const noSign = flags.has('--no-sign')
const storeDevSign = flags.has('--store-dev-sign')
const bundle = flags.has('--bundle')
for (const f of flags) {
  if (!['--skip-build', '--no-sign', '--store-dev-sign', '--bundle'].includes(f)) {
    console.error(`[pack-msix] unknown flag: ${f}`)
    process.exit(1)
  }
}
const signModeCount = [noSign, storeDevSign, bundle].filter(Boolean).length
if (signModeCount > 1) {
  console.error('[pack-msix] pick at most one of --no-sign / --store-dev-sign / --bundle')
  process.exit(1)
}
const isFormal = noSign || storeDevSign || bundle
const sourceManifestPath = isFormal ? formalManifestPath : devManifestPath

// Formal identity expected from Partner Center (maintainer-confirmed
// 2026-12-15). Enforced whenever the formal manifest is used so an
// accidental edit cannot silently produce a wrong-identity submission.
const FORMAL_IDENTITY = {
  name: 'corn323.Fan-Interactify',
  publisher: 'CN=28872353-F7BD-4081-9A07-F78441E64297',
  publisherDisplayName: 'corn323',
}

function run(cmd, cmdArgs, opts = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { WINAPP_CLI_TELEMETRY_OPTOUT: '1', ...process.env, ...(opts.env ?? {}) },
    ...opts,
    env: { WINAPP_CLI_TELEMETRY_OPTOUT: '1', ...process.env, ...(opts.env ?? {}) },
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
    env: { WINAPP_CLI_TELEMETRY_OPTOUT: '1', ...process.env, ...(opts.env ?? {}) },
    ...opts,
    env: { WINAPP_CLI_TELEMETRY_OPTOUT: '1', ...process.env, ...(opts.env ?? {}) },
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

// PE machine type from the exe header (IMAGE_FILE_HEADER.Machine after the
// DOS stub): 0x8664 = x64, 0xAA64 = ARM64.
function peMachine(file) {
  const buf = fs.readFileSync(file)
  if (buf.length < 0x40 || buf.toString('ascii', 0, 2) !== 'MZ') return null
  const peOffset = buf.readUInt32LE(0x3c)
  if (buf.length < peOffset + 6 || buf.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') return null
  return buf.readUInt16LE(peOffset + 4)
}

const ARCH = {
  x64: { manifestArch: 'x64', rustTarget: null, machine: 0x8664, cloudflaredTarget: 'win32-x64' },
  arm64: { manifestArch: 'arm64', rustTarget: 'aarch64-pc-windows-msvc', machine: 0xaa64, cloudflaredTarget: 'win32-x64' },
}
function exePathFor(arch) {
  const t = ARCH[arch].rustTarget
  return t
    ? path.join(repoRoot, 'target', t, 'release', exeName)
    : path.join(repoRoot, 'target', 'release', exeName)
}
function stagingDirFor(arch) {
  return path.join(desktopDir, `msix-staging-${arch}`)
}

// --- Manifest checks: four-part version sync + identity per mode ----------
if (!fs.existsSync(sourceManifestPath)) {
  console.error(`[pack-msix] manifest missing: ${sourceManifestPath}`)
  process.exit(1)
}
const manifestRaw = fs.readFileSync(sourceManifestPath, 'utf8')
const identityMatch = manifestRaw.match(/<Identity\b[^>]*>/s)?.[0] ?? ''
const attr = (name) => identityMatch.match(new RegExp(`${name}="([^"]+)"`))?.[1]
const identityName = attr('Name')
const publisher = attr('Publisher')
const manifestVersion = attr('Version')
const publisherDisplayName = manifestRaw.match(/<PublisherDisplayName>([^<]+)<\/PublisherDisplayName>/)?.[1]
const tauriConf = JSON.parse(fs.readFileSync(path.join(desktopDir, 'src-tauri', 'tauri.conf.json'), 'utf8'))
const expectedVersion = `${tauriConf.version}.0`
if (!identityName || !publisher || !manifestVersion || !publisherDisplayName) {
  console.error('[pack-msix] Identity Name/Publisher/Version and PublisherDisplayName must all be set in the manifest')
  process.exit(1)
}
if (manifestVersion !== expectedVersion) {
  console.error(`[pack-msix] MSIX version ${manifestVersion} != tauri version four-part ${expectedVersion}. Update the manifest Version.`)
  process.exit(1)
}
if (isFormal) {
  const mismatches = []
  if (identityName !== FORMAL_IDENTITY.name) mismatches.push(`Identity Name=${identityName}`)
  if (publisher !== FORMAL_IDENTITY.publisher) mismatches.push(`Publisher=${publisher}`)
  if (publisherDisplayName !== FORMAL_IDENTITY.publisherDisplayName) mismatches.push(`PublisherDisplayName=${publisherDisplayName}`)
  if (mismatches.length > 0) {
    console.error(`[pack-msix] FORMAL manifest identity mismatch (${mismatches.join(', ')}).`)
    console.error(`[pack-msix] Expected Name=${FORMAL_IDENTITY.name} Publisher=${FORMAL_IDENTITY.publisher} PublisherDisplayName=${FORMAL_IDENTITY.publisherDisplayName}.`)
    console.error('[pack-msix] Refusing to pack a wrong-identity Store package; fix desktop/msix/Package.appxmanifest.')
    process.exit(1)
  }
} else if (!/temporary/i.test(identityName) || !/temporary/i.test(publisher)) {
  console.error('[pack-msix] dev manifest lost its temporary identity markers; refusing to mix dev and formal identities.')
  process.exit(1)
}
console.log(`[pack-msix] mode=${isFormal ? (storeDevSign ? 'formal+devcert(local only)' : 'formal unsigned (Store)') : 'dev self-signed'} manifest=${path.basename(sourceManifestPath)} identity=${identityName} publisher=${publisher} version=${manifestVersion}`)
if (!isFormal) {
  console.warn('[pack-msix] WARNING: TEMPORARY development identity (not the Partner Center identity).')
  console.warn('[pack-msix] Local/CI sideload verification and GitHub-Releases test MSIX ONLY; never upload to the Store.')
}
if (storeDevSign) {
  console.warn('[pack-msix] WARNING: formal identity signed with a LOCAL dev certificate (install/WACK smoke test only).')
  console.warn('[pack-msix] Submit the --no-sign package to Partner Center, never this file.')
}

// --- WinApp CLI presence (official distribution: winget Microsoft.WinAppCli)
try {
  runCapture('winapp', ['--version'])
} catch {
  console.error('[pack-msix] `winapp` CLI not found. Install with:')
  console.error('  winget install Microsoft.WinAppCli --source winget')
  process.exit(1)
}
console.log('[pack-msix] winapp CLI found')

// --- Stage resources (strict cloudflared verification) and build the app --
// prepare-resources.mjs is the single staging source of truth for NSIS and
// MSIX alike; it fails hard on a missing/mismatched cloudflared. ARM64
// builds bundle the pinned win32-x64 cloudflared (emulated on ARM64), so
// FAN_CLOUDFLARED_TARGET mirrors desktop-platforms.yml's windows-arm64 leg.
const archesToBuild = bundle ? ['x64', 'arm64'] : [requestedArch]
const buildEnvs = {}
for (const arch of archesToBuild) {
  buildEnvs[arch] = { FAN_CLOUDFLARED_TARGET: ARCH[arch].cloudflaredTarget }
  run('node', [path.join(desktopDir, 'scripts', 'prepare-resources.mjs')], { env: buildEnvs[arch] })

  if (!skipBuild) {
    const buildArgs = ['run', 'tauri', 'build', '--', '--no-bundle']
    if (ARCH[arch].rustTarget) buildArgs.push('--target', ARCH[arch].rustTarget)
    run('npm', buildArgs, { cwd: desktopDir, env: buildEnvs[arch] })
  }
  const exePath = exePathFor(arch)
  if (!fs.existsSync(exePath)) {
    console.error(`[pack-msix] release exe missing for ${arch}: ${exePath}`)
    console.error(`[pack-msix] Build it first (npm run tauri build -- --no-bundle${ARCH[arch].rustTarget ? ` --target ${ARCH[arch].rustTarget}` : ''} in desktop/) or omit --skip-build.`)
    process.exit(1)
  }
  const machine = peMachine(exePath)
  if (machine !== ARCH[arch].machine) {
    console.error(`[pack-msix] PE machine mismatch for ${arch}: got 0x${(machine ?? -1).toString(16)}, expected 0x${ARCH[arch].machine.toString(16)} (${exePath})`)
    process.exit(1)
  }
  console.log(`[pack-msix] ${arch} exe verified: PE machine 0x${machine.toString(16)} ${exePath}`)
}

// --- Staging layout (mirrors the NSIS install directory) ------------------
function stagedManifest(arch) {
  // Template ProcessorArchitecture per arch; everything else identical, as
  // required for packages inside .msixbundle.
  const templated = manifestRaw.replace(/ProcessorArchitecture="[^"]+"/, `ProcessorArchitecture="${ARCH[arch].manifestArch}"`)
  if (templated === manifestRaw && ARCH[arch].manifestArch !== 'x64') {
    console.error('[pack-msix] could not template ProcessorArchitecture in manifest')
    process.exit(1)
  }
  return templated
}

function stageArch(arch) {
  const stagingDir = stagingDirFor(arch)
  fs.rmSync(stagingDir, { recursive: true, force: true })
  fs.mkdirSync(stagingDir, { recursive: true })
  fs.copyFileSync(exePathFor(arch), path.join(stagingDir, exeName))
  copyDir(path.join(desktopDir, 'resources', 'public'), path.join(stagingDir, 'public'))
  copyDir(path.join(desktopDir, 'resources', 'interactionPage'), path.join(stagingDir, 'interactionPage'))
  copyDir(path.join(desktopDir, 'resources', 'interactive'), path.join(stagingDir, 'interactive'))
  copyDir(path.join(desktopDir, 'resources', 'interactivePage'), path.join(stagingDir, 'interactivePage'))
  copyDir(path.join(desktopDir, 'resources', 'bin'), path.join(stagingDir, 'bin'))
  copyDir(path.join(msixDir, 'Assets'), path.join(stagingDir, 'Assets'))
  fs.writeFileSync(path.join(stagingDir, 'Package.appxmanifest'), stagedManifest(arch))
  fs.copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(stagingDir, 'LICENSE.txt'))
  fs.copyFileSync(path.join(msixDir, 'THIRD-PARTY-NOTICES.txt'), path.join(stagingDir, 'THIRD-PARTY-NOTICES.txt'))

  const requiredStaged = [
    exeName,
    'Package.appxmanifest',
    'LICENSE.txt',
    'THIRD-PARTY-NOTICES.txt',
    path.join('Assets', 'StoreLogo.png'),
    path.join('Assets', 'Square150x150Logo.png'),
    path.join('Assets', 'Square44x44Logo.png'),
    path.join('Assets', 'Wide310x150Logo.png'),
    path.join('public', 'index.html'),
    path.join('interactionPage', 'index.html'),
    path.join('interactive', 'index.html'),
    path.join('interactivePage', 'index.html'),
    path.join('bin', 'cloudflared.exe'),
  ]
  for (const rel of requiredStaged) {
    if (!fs.existsSync(path.join(stagingDir, rel))) {
      console.error(`[pack-msix] staged file missing (${arch}): ${rel}`)
      process.exit(1)
    }
  }
  console.log(`[pack-msix] staging layout ready (${arch}): ${stagingDir}`)
  return stagingDir
}

const REQUIRED_ENTRIES = [
  exeName,
  'Package.appxmanifest',
  'LICENSE.txt',
  'THIRD-PARTY-NOTICES.txt',
  'Assets/StoreLogo.png',
  'Assets/Square150x150Logo.png',
  'Assets/Square44x44Logo.png',
  'Assets/Wide310x150Logo.png',
  'public/index.html',
  'interactionPage/index.html',
  'interactive/index.html',
  'interactivePage/index.html',
  'bin/cloudflared.exe',
]

function listPackageEntries(pkgPath) {
  // MSIX/bunlde is a ZIP; `tar` ships with Windows 10+.
  try {
    return runCapture('tar', ['-tf', pkgPath])
  } catch {
    console.warn('[pack-msix] `tar` unavailable; falling back to PowerShell ZipFile listing')
    return runCapture('pwsh', ['-NoProfile', '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::OpenRead('${pkgPath.replaceAll("'", "''")}').Entries | ForEach-Object { $_.FullName }`])
  }
}

function verifyPackageEntries(pkgPath, label) {
  const listing = listPackageEntries(pkgPath)
  const entries = listing.split(/\r?\n/).map((s) => s.trim().replaceAll('\\', '/')).filter(Boolean)
  const missing = REQUIRED_ENTRIES.filter((e) => !entries.includes(e))
  if (missing.length > 0) {
    console.error(`[pack-msix] ${label} missing entries: ${missing.join(', ')}`)
    console.error(`[pack-msix] actual entries:\n${entries.join('\n')}`)
    process.exit(1)
  }
  console.log(`[pack-msix] verified ${label}: ${entries.length} entries incl. exe, manifest, Assets, public/, interactionPage/, interactive/, interactivePage/, bin/cloudflared.exe, notices`)
  return entries
}

function packSingle(arch) {
  const stagingDir = stageArch(arch)
  const suffix = storeDevSign
    ? 'StoreIdentityDevSignedLocalOnly'
    : isFormal
      ? 'UnsignedForStore'
      : 'DevSelfSigned'
  const outName = `Fan-Interactify_${manifestVersion}_${arch}_${suffix}.msix`
  const outPath = path.join(msixDir, outName)
  fs.rmSync(outPath, { force: true })

  const packArgs = [
    'pack', stagingDir,
    '--manifest', path.join(stagingDir, 'Package.appxmanifest'),
    '--exe', exeName,
    '--output', outPath,
  ]
  if (noSign) {
    packArgs.push('--no-sign')
    run('winapp', packArgs)
  } else {
    // Dev or formal-local: a dev certificate generated from the SELECTED
    // manifest so its subject matches that manifest's Publisher. The
    // formal-local cert is kept in a separate file from the temporary dev
    // cert so subjects can never be crossed.
    const certPath = path.join(msixDir, isFormal ? 'store-devcert.pfx' : 'devcert.pfx')
    run('winapp', [
      'cert', 'generate',
      '--manifest', sourceManifestPath,
      '--output', certPath,
      '--if-exists', 'skip',
    ])
    run('winapp', [...packArgs, '--cert', certPath])
  }

  if (!fs.existsSync(outPath)) {
    console.error(`[pack-msix] winapp pack did not produce: ${outPath}`)
    process.exit(1)
  }
  verifyPackageEntries(outPath, `${arch} package`)
  console.log(`[pack-msix] ${outName} size=${fs.statSync(outPath).size} sha256=${sha256(outPath)}`)
  console.log(`[pack-msix] full path: ${outPath}`)
  return outPath
}

// --- Pack -------------------------------------------------------------------
if (bundle) {
  const dirs = archesToBuild.map(stageArch)
  const outName = `Fan-Interactify_${manifestVersion}_UnsignedForStore.msixbundle`
  const outPath = path.join(msixDir, outName)
  fs.rmSync(outPath, { force: true })
  run('winapp', [
    'pack', ...dirs,
    '--exe', exeName,
    '--no-sign',
    '--output', outPath,
  ])
  if (!fs.existsSync(outPath)) {
    console.error(`[pack-msix] winapp pack did not produce: ${outPath}`)
    process.exit(1)
  }
  // A bundle is a ZIP of the per-arch .msix packages plus the bundle
  // manifest; the per-package contents are verified again on unpack in CI
  // (msix-build.yml) and by the staging checks above.
  const entries = listPackageEntries(outPath).split(/\r?\n/).map((s) => s.trim().replaceAll('\\', '/')).filter(Boolean)
  console.log(`[pack-msix] bundle entries:\n${entries.join('\n')}`)
  const hasBundleManifest = entries.some((e) => /AppxBundleManifest\.xml/i.test(e))
  const innerMsix = entries.filter((e) => /\.msix$/i.test(e))
  if (!hasBundleManifest || innerMsix.length < 2) {
    console.error('[pack-msix] bundle contents unexpected: expected AppxBundleManifest.xml + >=2 inner .msix packages')
    process.exit(1)
  }
  console.log(`[pack-msix] ${outName} size=${fs.statSync(outPath).size} sha256=${sha256(outPath)}`)
  console.log(`[pack-msix] full path: ${outPath}`)
} else {
  packSingle(requestedArch)
}
