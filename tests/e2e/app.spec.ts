import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'

test('desktop app opens settings first and exposes the three tabs', async () => {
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
    await expect.poll(() => window.url()).toMatch(/\/settings$/)
    await expect(window.locator('.page-title')).toHaveText('設定')
    await expect(window.getByRole('button', { name: '啟動服務' })).toBeVisible()

    await expect(window.locator('.titlebar-nav')).toBeVisible()
    await expect(window.locator('.sidebar')).toHaveCount(0)
    await expect(window.locator('.stick-stage')).toHaveCount(0)
    await expect(window.locator('#stage')).toHaveCount(0)
    await expect(window.locator('.connection-value')).toHaveText('互動服務未啟動')
    await expect(window.locator('.qr-frame img')).toHaveCount(0)

    await expect(window.locator('#obs')).toBeVisible()
    await expect(window.getByText('http://localhost:3001/interactionPage')).toBeVisible()
    await expect(window.getByText('1920 × 1080', { exact: true })).toBeVisible()

    await window.screenshot({ path: 'test-results/settings-stopped.png' })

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
        const titlebar = document.querySelector('.titlebar')
        const contentOverflow = content
          ? content.scrollWidth - content.clientWidth
          : 999
        const titlebarOverflow = titlebar
          ? titlebar.scrollWidth - titlebar.clientWidth
          : 999
        return Math.max(contentOverflow, titlebarOverflow)
      }), { timeout: 10_000 }).toBeLessThanOrEqual(1)
      await window.screenshot({ path: `test-results/settings-${viewport.width}x${viewport.height}.png` })
    }
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1180, 780)
    })

    await window.getByRole('link', { name: '首頁' }).click()
    await expect.poll(() => window.url()).toMatch(/\/$/)
    await expect(window.locator('.home-title')).toBeVisible()
    await expect(window.getByText('玉米（corn323）').first()).toBeVisible()
    await expect(window.getByRole('link', { name: 'GitHub 專案' })).toHaveAttribute('href', 'https://github.com/corn323/fan-interactify')
    await expect(window.getByRole('link', { name: '首頁' })).toHaveAttribute('aria-current', 'page')
    await expect(window.getByRole('button', { name: '啟動服務' })).toHaveCount(0)
    await window.screenshot({ path: 'test-results/home.png' })

    await window.getByRole('link', { name: '設定' }).click()
    await expect.poll(() => window.url()).toMatch(/\/settings$/)
    await expect(window.locator('.page-title')).toHaveText('設定')
    await expect(window.getByRole('link', { name: '設定' })).toHaveAttribute('aria-current', 'page')
    await expect(window.getByRole('button', { name: '啟動服務' })).toBeVisible()

    await window.getByRole('link', { name: '螢光棒自訂' }).click()
    await expect.poll(() => window.url()).toMatch(/\/waving-items$/)
    await expect(window.locator('.page-title')).toHaveText('螢光棒自訂')
    await expect(window.getByRole('link', { name: '螢光棒自訂' })).toHaveAttribute('aria-current', 'page')
    await expect(window.getByRole('button', { name: '經典螢光棒' })).toBeVisible()
    await expect(window.getByRole('button', { name: '自訂圖片', exact: true })).toBeVisible()
    await expect(window.getByRole('button', { name: '愛心應援棒' })).toHaveCount(0)
    await expect(window.getByRole('button', { name: '星星魔法棒' })).toHaveCount(0)
    await expect(window.getByRole('button', { name: '應援扇' })).toHaveCount(0)
    await expect(window.locator('.preview-stick')).toBeVisible()
    await window.screenshot({ path: 'test-results/waving-items.png' })

    const colorInput = window.locator('input[type="color"]')
    await colorInput.evaluate((element) => {
      const input = element as HTMLInputElement
      input.value = '#c58e9d'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await window.reload()
    await expect(window.locator('input[type="color"]')).toHaveValue('#c58e9d')
    await expect.poll(() => window.url()).toMatch(/\/waving-items$/)

    const themeButton = window.locator('.titlebar-button').first()
    const before = await window.locator('html').getAttribute('data-theme')
    await themeButton.click()
    await expect(window.locator('html')).not.toHaveAttribute('data-theme', before ?? '')
    await window.screenshot({ path: 'test-results/theme-toggled.png' })

    await window.getByRole('link', { name: '設定' }).click()
    await window.getByRole('button', { name: '啟動服務' }).click()
    await expect(window.locator('.connection-value')).toHaveText('互動服務已就緒', { timeout: 60_000 })
    await expect(window.locator('.qr-frame img')).toBeVisible({ timeout: 60_000 })
    await expect(window.locator('.share-url').first()).toContainText('https://')
    await window.screenshot({ path: 'test-results/settings-online.png' })

    await window.getByRole('button', { name: '停止服務' }).click()
    await expect(window.locator('.connection-value')).toHaveText('互動服務未啟動')

    await window.goto('app://fan-interactify/settings')
    await expect.poll(() => window.url()).toMatch(/\/settings$/)
    await expect(window.locator('.page-title')).toHaveText('設定')

    await window.goto('app://fan-interactify/obs')
    await expect.poll(() => window.url()).toMatch(/\/settings#obs$/)

    await window.goto('app://fan-interactify/preferences')
    await expect.poll(() => window.url()).toMatch(/\/waving-items$/)

    await window.goto('app://fan-interactify/about')
    await expect.poll(() => window.url()).toMatch(/#developer$/)

    await window.goto('app://fan-interactify/data')
    await expect.poll(() => window.url()).toMatch(/\/settings$/)

    expect(errors).toEqual([])
  }
  finally {
    await app.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
