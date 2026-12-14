import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const source = path.join(root, 'interactionPage')
const target = path.join(root, 'liveStickInteractionPage')
const files = ['index.html', 'obs.css', 'obs.js']

for (const file of files) {
  if (!fs.existsSync(path.join(source, file))) {
    throw new Error(`Missing interaction page source: interactionPage/${file}`)
  }
}

fs.rmSync(target, { recursive: true, force: true })
fs.mkdirSync(target, { recursive: true })

for (const file of files) {
  fs.copyFileSync(path.join(source, file), path.join(target, file))
}

console.log('Interaction page generated into liveStickInteractionPage')
