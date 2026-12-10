import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'

test('desktop app starts stopped, starts manually, and navigates settings pages', async () => {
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
    await expect(window.locator('.page-title')).toHaveText('讓觀眾加入你的互動')
    await expect(window.locator('.titlebar-brand')).toBeVisible()
    await expect(window.locator('.connection-value')).toHaveText('互動服務未啟動')
    await expect(window.locator('.qr-frame img')).toHaveCount(0)
    await window.screenshot({ path: 'test-results/settings-stopped.png' })

    await window.getByRole('button', { name: '啟動服務' }).click()
    await expect(window.locator('.connection-value')).toHaveText('互動服務已就緒', { timeout: 60_000 })
    await expect(window.locator('.qr-frame img')).toBeVisible({ timeout: 60_000 })
    await expect(window.locator('.share-url').first()).toContainText('https://')
    await window.screenshot({ path: 'test-results/settings-online.png' })

    const themeButton = window.locator('.titlebar-button').first()
    const before = await window.locator('html').getAttribute('data-theme')
    await themeButton.click()
    await expect(window.locator('html')).not.toHaveAttribute('data-theme', before ?? '')
    await window.screenshot({ path: 'test-results/settings-theme-toggled.png' })

    await window.getByRole('link', { name: 'OBS 設定', exact: true }).click()
    await expect(window.locator('.page-title')).toHaveText('把互動畫面加進直播')

    await window.getByRole('link', { name: '介面偏好', exact: true }).click()
    await expect(window.locator('.page-title')).toHaveText('調整顯示方式')
    await expect(window.getByRole('radio', { name: /淺色/ })).toBeVisible()

    await window.getByRole('link', { name: '資料管理', exact: true }).click()
    await expect(window.locator('.page-title')).toHaveText('管理本機資料')

    await window.getByRole('link', { name: '關於', exact: true }).click()
    await expect(window.locator('.page-title')).toHaveText('Fan-Interactify')

    await window.getByRole('link', { name: '連線設定', exact: true }).click()
    await expect(window.locator('.page-title')).toHaveText('讓觀眾加入你的互動')
    await window.getByRole('button', { name: '停止服務' }).click()
    await expect(window.locator('.connection-value')).toHaveText('互動服務未啟動')

    expect(errors).toEqual([])
  }
  finally {
    await app.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
