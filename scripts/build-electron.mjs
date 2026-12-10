import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'dist-electron')

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  sourcemap: true,
  packages: 'external',
  external: ['electron'],
  logLevel: 'info',
  legalComments: 'none',
}

await build({
  ...shared,
  entryPoints: [
    path.join(root, 'electron', 'main.ts'),
  ],
  outfile: path.join(outDir, 'main.js'),
})

await build({
  ...shared,
  entryPoints: [
    path.join(root, 'electron', 'preload.ts'),
  ],
  outfile: path.join(outDir, 'preload.js'),
})

await build({
  ...shared,
  entryPoints: [
    path.join(root, 'electron', 'webrtcPreload.ts'),
  ],
  outfile: path.join(outDir, 'webrtcPreload.js'),
})

fs.copyFileSync(
  path.join(root, 'electron', 'webrtcAgent.html'),
  path.join(outDir, 'webrtcAgent.html'),
)

console.log('Electron main/preload built into dist-electron')
