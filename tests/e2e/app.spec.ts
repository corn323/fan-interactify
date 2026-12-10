import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'

test('desktop app opens the connection workspace and legacy routes redirect', async () => {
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
    await expect(window.locator('.page-title')).toHaveText('直播互動控制台')
    await expect(window.locator('.titlebar-brand')).toBeVisible()
    await expect(window.locator('.sidebar')).toHaveCount(0)
    await expect(window.locator('.connection-value')).toHaveText('互動服務未啟動')
    await expect(window.locator('.qr-frame img')).toHaveCount(0)

    await expect(window.locator('#appearance')).toBeVisible()
    await expect(window.locator('#obs')).toBeVisible()
    await expect(window.getByText('http://localhost:3001/interactionPage')).toBeVisible()
    await expect(window.getByText('1920 × 1080', { exact: true })).toBeVisible()

    await window.screenshot({ path: 'test-results/workspace-stopped.png' })

    for (const viewport of [
      { width: 960, height: 640 },
      { width: 1180, height: 780 },
      { width: 1920, height: 1080 },
    ]) {
      await app.evaluate(({ BrowserWindow }, size) => {
        BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height)
      }, viewport)
      await expect.poll(async () => window.evaluate(() => {
        const content = document.querySelector('.app-content')
        return content
          ? content.scrollWidth - content.clientWidth
          : 999
      }), { timeout: 10_000 }).toBeLessThanOrEqual(1)
      await window.screenshot({ path: `test-results/workspace-${viewport.width}x${viewport.height}.png` })
    }
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1180, 780)
    })

    await window.getByRole('button', { name: '愛心應援棒' }).click()
    await expect(window.getByRole('button', { name: '愛心應援棒' })).toHaveAttribute('aria-pressed', 'true')
    await expect(window.locator('.preview-stick')).toHaveAttribute('src', /^data:image\/svg\+xml/)

    await window.reload()
    await expect(window.locator('.page-title')).toHaveText('直播互動控制台')
    await expect(window.getByRole('button', { name: '愛心應援棒' })).toHaveAttribute('aria-pressed', 'true')

    const themeButton = window.locator('.titlebar-button').first()
    const before = await window.locator('html').getAttribute('data-theme')
    await themeButton.click()
    await expect(window.locator('html')).not.toHaveAttribute('data-theme', before ?? '')
    await window.screenshot({ path: 'test-results/workspace-theme-toggled.png' })

    await window.getByRole('button', { name: '啟動服務' }).click()
    await expect(window.locator('.connection-value')).toHaveText('互動服務已就緒', { timeout: 60_000 })
    await expect(window.locator('.qr-frame img')).toBeVisible({ timeout: 60_000 })
    await expect(window.locator('.share-url').first()).toContainText('https://')
    await window.screenshot({ path: 'test-results/workspace-online.png' })

    await window.getByRole('button', { name: '停止服務' }).click()
    await expect(window.locator('.connection-value')).toHaveText('互動服務未啟動')

    await window.goto('app://fan-interactify/settings')
    await expect.poll(() => window.url()).toMatch(/app:\/\/fan-interactify\/$/)

    await window.goto('app://fan-interactify/obs')
    await expect.poll(() => window.url()).toMatch(/#obs$/)

    await window.goto('app://fan-interactify/preferences')
    await expect.poll(() => window.url()).toMatch(/#appearance$/)

    await window.goto('app://fan-interactify/about')
    await expect.poll(() => window.url()).toMatch(/#about$/)

    await window.goto('app://fan-interactify/data')
    await expect.poll(() => window.url()).toMatch(/#about$/)

    expect(errors).toEqual([])
  }
  finally {
    await app.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
