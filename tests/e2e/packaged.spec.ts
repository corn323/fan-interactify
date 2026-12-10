import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'

const executablePath = process.env.FAN_INTERACTIFY_PACKAGED_EXE
const requiresPackagedBuild = Boolean(process.env.CI)

test.skip(!executablePath && !requiresPackagedBuild, 'set FAN_INTERACTIFY_PACKAGED_EXE to test a packaged build')

test('packaged build opens the home page and renders through the app protocol', async () => {
  test.setTimeout(120_000)
  if (!executablePath) {
    throw new Error('FAN_INTERACTIFY_PACKAGED_EXE must be set in CI')
  }
  if (!fs.existsSync(executablePath)) {
    throw new Error(`Packaged executable not found: ${executablePath}`)
  }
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
    await expect.poll(() => new URL(window.url()).pathname).toBe('/')
    const initialSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getContentSize())
    expect(initialSize?.[0]).toBeCloseTo(1120, -1)
    expect(initialSize?.[1]).toBeCloseTo(720, -1)
    const minimumSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getMinimumSize())
    expect(minimumSize).toEqual([1120, 650])
    await expect(window.locator('.home-title')).toHaveText('讓觀眾的應援，即時出現在直播畫面')
    await expect(window.locator('.stick-stage')).toHaveCount(0)
    await expect(window.locator('.home-feature')).toHaveCount(4)
    await expect(window.locator('.sidebar')).toHaveCount(0)
    await expect(window.locator('.titlebar-nav')).toBeVisible()
    await expect(window.locator('footer#developer')).toContainText('玉米（corn323）')

    await window.getByRole('link', { name: '設定' }).click()
    await expect.poll(() => new URL(window.url()).pathname).toBe('/settings')
    await expect(window.locator('.page-title')).toHaveText('設定')
    await expect(window.locator('#obs')).toBeVisible()
    await expect(window.locator('.connection-value')).toHaveText('互動服務未啟動')
    await window.getByRole('button', { name: '啟動服務' }).click()
    await expect(window.locator('.qr-frame img')).toBeVisible({ timeout: 60_000 })
    await window.screenshot({ path: 'test-results/packaged.png' })
  }
  finally {
    await app.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
