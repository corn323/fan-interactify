import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'

test('desktop app launches, creates a public URL, and switches theme', async () => {
  test.setTimeout(120_000)
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-e2e-'))

  const app = await electron.launch({
    args: ['.'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      FAN_INTERACTIFY_MOCK_TUNNEL: '1',
      FAN_INTERACTIFY_USER_DATA_DIR: userDataDir,
    },
  })

  try {
    const window = await app.firstWindow()
    const errors: string[] = []
    window.on('console', (message) => {
      if (message.type() === 'error') {
        errors.push(message.text())
      }
    })

    await expect(window).toHaveTitle(/Fan-Interactify/)
    await expect(window.locator('.page-title')).toHaveText('讓觀眾一起揮動螢光棒')
    await expect(window.locator('.titlebar-brand')).toBeVisible()
    await expect(window.locator('.control-actions .btn').first()).toBeVisible()
    await expect(window.locator('.qr-frame')).toBeVisible()

    await expect(window.locator('.qr-frame img')).toBeVisible({ timeout: 60_000 })
    await expect(window.locator('.qr-url')).toContainText('https://')
    await window.screenshot({ path: 'test-results/home-online.png' })

    await window.getByRole('button', { name: '切換為深色主題' }).click()
    await expect(window.locator('html')).toHaveAttribute('data-theme', 'dark')
    await window.screenshot({ path: 'test-results/home-dark.png' })

    await window.getByRole('link', { name: '設定' }).click()
    await expect(window.locator('.page-title')).toHaveText('偏好設定')
    await expect(window.getByRole('radio', { name: /淺色/ })).toBeVisible()
    await window.screenshot({ path: 'test-results/settings-dark.png' })

    expect(errors).toEqual([])
  }
  finally {
    await app.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
