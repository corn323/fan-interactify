import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { createRelayServer } from './app'
import { RELAY_BUILD } from './build'
import { loadRelayConfig } from './config'

async function main(): Promise<void> {
  const config = loadRelayConfig()
  const indexFile = path.join(config.audienceDir, 'index.html')
  if (!fs.existsSync(indexFile)) {
    throw new Error(`Audience directory is missing index.html: ${config.audienceDir}`)
  }
  if (!config.hostKey) {
    console.warn('[relay] RELAY_HOST_KEY is empty: session creation is public and quota-limited. Set it to require a key.')
  }
  if (!config.publicBaseUrl) {
    console.warn('[relay] RELAY_PUBLIC_URL is not set: join URLs use the request host.')
  }

  const relay = createRelayServer(config)
  const port = await relay.start()
  console.info(`[relay] build: ${RELAY_BUILD.version} ${RELAY_BUILD.commit}${RELAY_BUILD.dirty
    ? ' (dirty)'
    : ''} built at ${RELAY_BUILD.builtAt}`)
  console.info(`[relay] listening on 127.0.0.1:${port}`)
  console.info(`[relay] audience directory: ${config.audienceDir}`)
  console.info(`[relay] public url: ${config.publicBaseUrl ?? '(request host)'}`)

  let stopping = false
  const shutdown = (signal: string): void => {
    if (stopping) {
      return
    }
    stopping = true
    console.info(`[relay] shutting down (${signal})`)
    relay.stop()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error('[relay] shutdown failed', error)
        process.exit(1)
      })
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((error: unknown) => {
  console.error('[relay] failed to start', error)
  process.exit(1)
})
