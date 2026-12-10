import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'dist-relay')
const outFile = path.join(outDir, 'server.cjs')

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

let commit = 'unknown'
let dirty = true
try {
  commit = git(['rev-parse', 'HEAD']) || 'unknown'
  dirty = git(['status', '--porcelain']).length > 0
}
catch {
  console.warn('Git metadata is unavailable; the relay build is marked dirty with an unknown commit.')
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const buildInfo = {
  version: typeof pkg.version === 'string'
    ? pkg.version
    : '0.0.0',
  commit,
  builtAt: new Date().toISOString(),
  dirty,
}

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

await build({
  entryPoints: [
    path.join(root, 'server', 'relay', 'index.ts'),
  ],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: false,
  minify: false,
  legalComments: 'none',
  external: ['bufferutil', 'utf-8-validate'],
  define: {
    __RELAY_BUILD__: JSON.stringify(buildInfo),
  },
  logLevel: 'info',
})

const bundled = fs.readFileSync(outFile, 'utf8')
if (commit !== 'unknown' && !bundled.includes(commit)) {
  throw new Error('Build metadata was not embedded in server.cjs')
}

fs.writeFileSync(path.join(outDir, 'build.json'), `${JSON.stringify(buildInfo, null, 2)}\n`)
fs.cpSync(path.join(root, 'audience'), path.join(outDir, 'audience'), { recursive: true })

console.log(`Relay server bundled into dist-relay/server.cjs (${buildInfo.version} ${buildInfo.commit}${buildInfo.dirty
  ? ' dirty'
  : ''})`)
