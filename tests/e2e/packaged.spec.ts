import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'

const executablePath = process.env.FAN_INTERACTIFY_PACKAGED_EXE

test.skip(!executablePath, 'set FAN_INTERACTIFY_PACKAGED_EXE to test a packaged build')

test('packaged build renders through the app protocol', async () => {
  test.setTimeout(120_000)
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-packaged-'))
  const app = await electron.launch({
    executablePath,
    args: [],
    env: {
      ...process.env,
      NODE_ENV: 'test',
      FAN_INTERACTIFY_MOCK_TUNNEL: '1',
      FAN_INTERACTIFY_USER_DATA_DIR: userDataDir,
    },
  })

  try {
    const window = await app.firstWindow()
    await expect(window).toHaveTitle(/Fan-Interactify/)
    await expect(window.locator('.page-title')).toHaveText('讓觀眾一起揮動螢光棒')
    await expect(window.locator('.qr-frame img')).toBeVisible({ timeout: 60_000 })
    await window.screenshot({ path: 'test-results/packaged.png' })
  }
  finally {
    await app.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
