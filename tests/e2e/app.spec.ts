import type { ElectronApplication, Page } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'

const SHORTENER_ENDPOINT = 'https://shorten.corn323.com/api/create'
const MOCK_SHORT_URL = 'https://shorten.corn323.com/Test1234'

async function launchApp(userDataDir: string): Promise<ElectronApplication> {
  return electron.launch({
    args: ['.'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      FAN_INTERACTIFY_MOCK_TUNNEL: '1',
      FAN_INTERACTIFY_USER_DATA_DIR: userDataDir,
    },
  })
}

async function setWindowSize(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height)
  }, { width, height })
}

function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const content = document.querySelector('.app-content')
    const titlebar = document.querySelector('.titlebar')
    const contentOverflow = content
      ? content.scrollWidth - content.clientWidth
      : 999
    const titlebarOverflow = titlebar
      ? titlebar.scrollWidth - titlebar.clientWidth
      : 999
    return Math.max(contentOverflow, titlebarOverflow)
  })
}

function verticalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const content = document.querySelector('.app-content')
    return content
      ? content.scrollHeight - content.clientHeight
      : 999
  })
}

function titleLineCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    const title = document.querySelector('.home-title')
    if (!title) {
      return 0
    }
    const lineHeight = Number.parseFloat(getComputedStyle(title).lineHeight)
    return Math.round(title.getBoundingClientRect().height / lineHeight)
  })
}

interface HomeMetrics {
  contentCenterX: number
  heroCenterX: number
  footerCenterX: number
  heroTopGap: number
  footerInside: boolean
}

function homeMetrics(page: Page): Promise<HomeMetrics> {
  return page.evaluate(() => {
    const content = document.querySelector('.app-content')?.getBoundingClientRect()
    const hero = document.querySelector('.home-hero')?.getBoundingClientRect()
    const footer = document.querySelector('.home-footer')?.getBoundingClientRect()
    if (!content || !hero || !footer) {
      return {
        contentCenterX: -1,
        heroCenterX: -2,
        footerCenterX: -3,
        heroTopGap: -1,
        footerInside: false,
      }
    }
    return {
      contentCenterX: content.left + content.width / 2,
      heroCenterX: hero.left + hero.width / 2,
      footerCenterX: footer.left + footer.width / 2,
      heroTopGap: hero.top - content.top,
      footerInside: footer.bottom <= content.bottom + 1,
    }
  })
}

function overlaps(
  first: { x: number, y: number, width: number, height: number } | null,
  second: { x: number, y: number, width: number, height: number } | null,
): boolean {
  if (!first || !second) {
    return false
  }
  return first.x < second.x + second.width
    && first.x + first.width > second.x
    && first.y < second.y + second.height
    && first.y + first.height > second.y
}

async function stubShortUrl(app: ElectronApplication, result: 'success' | 'failure'): Promise<void> {
  await app.evaluate(async (_electronModule, options) => {
    const globalStore = globalThis as unknown as { fetch: typeof fetch }
    const original = globalStore.fetch.bind(globalThis)
    globalStore.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
      if (url !== options.endpoint) {
        return original(input, init)
      }
      if (options.result === 'failure') {
        throw new TypeError('mock shortener offline')
      }
      return new Response(JSON.stringify({
        ok: true,
        id: 'Test1234',
        shortUrl: options.mockUrl,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
  }, { endpoint: SHORTENER_ENDPOINT, result, mockUrl: MOCK_SHORT_URL })
}

test('desktop app opens the home page first and keeps the three tabs working', async () => {
  test.setTimeout(180_000)
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-e2e-'))

  const app = await launchApp(userDataDir)

  try {
    const window = await app.firstWindow()
    const errors: string[] = []
    window.on('console', (message) => {
      if (message.type() === 'error') {
        errors.push(message.text())
      }
    })

    await expect(window).toHaveTitle(/Fan-Interactify/)
    await expect.poll(() => new URL(window.url()).pathname).toBe('/')
    const initialSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getContentSize())
    expect(initialSize?.[0]).toBeCloseTo(1120, -1)
    expect(initialSize?.[1]).toBeCloseTo(720, -1)
    const minimumSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getMinimumSize())
    expect(minimumSize).toEqual([1120, 650])
    await expect(window.locator('.home-title')).toHaveText('讓觀眾的應援，即時出現在直播畫面')
    await expect.poll(() => titleLineCount(window)).toBe(1)

    await expect(window.locator('.stick-stage')).toHaveCount(0)
    await expect(window.locator('.home-features')).toBeVisible()
    await expect(window.locator('.home-feature')).toHaveCount(4)
    await expect(window.locator('.home-features')).toContainText('手機感測互動')
    await expect(window.locator('.home-features')).toContainText('多人即時同步')
    await expect(window.locator('.home-features')).toContainText('OBS 透明畫面')
    await expect(window.locator('.home-features')).toContainText('自訂應援物')
    await expect(window.locator('#developer')).toHaveCount(1)
    await expect(window.locator('footer#developer')).toHaveCount(1)
    await expect(window.locator('footer#developer')).toContainText('免費使用')
    await expect(window.locator('footer#developer')).toContainText('玉米（corn323）')
    await expect(window.locator('footer#developer')).toContainText('版本：2.0.0')
    await expect(window.getByRole('link', { name: '玉米的個人網站' })).toHaveAttribute('href', 'https://web.corn323.com')
    await expect(window.getByRole('link', { name: '本專案原始碼' })).toHaveAttribute('href', 'https://github.com/corn323/fan-interactify')
    await expect(window.getByRole('link', { name: '首頁' })).toHaveAttribute('aria-current', 'page')
    await expect(window.getByRole('link', { name: '開始使用' })).toBeVisible()
    await expect(window.getByRole('link', { name: '自訂螢光棒' })).toBeVisible()
    await expect(window.getByRole('button', { name: '啟動服務' })).toHaveCount(0)
    await expect(window.getByRole('button', { name: '停止服務' })).toHaveCount(0)

    for (const viewport of [
      { width: 1120, height: 720 },
      { width: 1120, height: 650 },
      { width: 1920, height: 1080 },
    ]) {
      await setWindowSize(app, viewport.width, viewport.height)
      await expect.poll(() => titleLineCount(window), { timeout: 10_000 }).toBe(1)
      const metrics = await homeMetrics(window)
      expect(Math.abs(metrics.heroCenterX - metrics.contentCenterX)).toBeLessThanOrEqual(2)
      expect(Math.abs(metrics.footerCenterX - metrics.contentCenterX)).toBeLessThanOrEqual(2)
      expect(metrics.heroTopGap).toBeGreaterThanOrEqual(20)
      expect(metrics.footerInside).toBe(true)
      await expect.poll(() => horizontalOverflow(window), { timeout: 10_000 }).toBeLessThanOrEqual(1)
      await expect.poll(() => verticalOverflow(window), { timeout: 10_000 }).toBeLessThanOrEqual(1)
      await window.screenshot({ path: `test-results/home-${viewport.width}x${viewport.height}.png` })
    }
    await setWindowSize(app, 1120, 720)

    const homeThemeButton = window.locator('.titlebar-button').first()
    const lightTheme = await window.locator('html').getAttribute('data-theme')
    await homeThemeButton.click()
    await expect(window.locator('html')).not.toHaveAttribute('data-theme', lightTheme ?? '')
    await expect.poll(() => horizontalOverflow(window)).toBeLessThanOrEqual(1)
    await window.screenshot({ path: 'test-results/home-dark.png' })
    await homeThemeButton.click()
    await expect(window.locator('html')).toHaveAttribute('data-theme', lightTheme ?? '')

    await window.getByRole('link', { name: '設定' }).click()
    await expect.poll(() => new URL(window.url()).pathname).toBe('/settings')
    await expect(window.locator('.page-title')).toHaveText('設定')
    await expect(window.getByRole('link', { name: '設定' })).toHaveAttribute('aria-current', 'page')
    await expect(window.getByRole('button', { name: '啟動服務' })).toBeVisible()
    await expect(window.locator('.connection-value')).toHaveText('互動服務未啟動')
    await expect(window.locator('.qr-frame img')).toHaveCount(0)
    await expect(window.getByText('http://localhost:3001/interactionPage')).toBeVisible()
    await expect(window.getByText('1920 × 1080', { exact: true })).toBeVisible()
    await expect(window.getByText('透明', { exact: true })).toBeVisible()

    const tipsButton = window.getByRole('button', { name: '分享小提醒', exact: true })
    await expect(tipsButton).toHaveAttribute('aria-expanded', 'false')
    await expect(window.locator('#share-tips')).toHaveCount(0)
    await tipsButton.click()
    await expect(tipsButton).toHaveAttribute('aria-expanded', 'true')
    await expect(window.locator('#share-tips')).toBeVisible()
    await expect(window.locator('#share-tips')).toContainText('公開網址是臨時的')
    await expect(window.locator('#share-tips')).toContainText('短網址只在目前服務期間有效')
    await expect(window.locator('#share-tips')).toContainText('原始連結仍可正常加入互動')

    const tipsBox = await window.locator('#share-tips').boundingBox()
    const startBox = await window.getByRole('button', { name: '啟動服務' }).boundingBox()
    const qrBox = await window.locator('.qr-frame').boundingBox()
    expect(overlaps(tipsBox, startBox)).toBe(false)
    expect(overlaps(tipsBox, qrBox)).toBe(false)

    await window.keyboard.press('Escape')
    await expect(window.locator('#share-tips')).toHaveCount(0)
    await tipsButton.click()
    await expect(window.locator('#share-tips')).toBeVisible()
    await window.locator('.page-title').click()
    await expect(window.locator('#share-tips')).toHaveCount(0)
    await tipsButton.click()
    await window.getByRole('button', { name: '關閉分享小提醒' }).click()
    await expect(window.locator('#share-tips')).toHaveCount(0)

    for (const viewport of [
      { width: 1120, height: 720 },
      { width: 1120, height: 650 },
      { width: 1920, height: 1080 },
    ]) {
      await setWindowSize(app, viewport.width, viewport.height)
      await expect.poll(() => horizontalOverflow(window), { timeout: 10_000 }).toBeLessThanOrEqual(1)
      await expect.poll(() => verticalOverflow(window), { timeout: 10_000 }).toBeLessThanOrEqual(1)
      await window.screenshot({ path: `test-results/settings-${viewport.width}x${viewport.height}.png` })
    }
    await setWindowSize(app, 1120, 720)

    await stubShortUrl(app, 'success')
    await window.getByRole('button', { name: '啟動服務' }).click()
    await expect(window.locator('.connection-value')).toHaveText('互動服務已就緒', { timeout: 60_000 })
    await expect(window.locator('.qr-frame img')).toBeVisible({ timeout: 60_000 })
    await expect(window.locator('.share-url').first()).toContainText('https://')
    await window.screenshot({ path: 'test-results/settings-online.png' })

    for (const viewport of [
      { width: 1120, height: 720 },
      { width: 1120, height: 650 },
    ]) {
      await setWindowSize(app, viewport.width, viewport.height)
      await expect.poll(() => verticalOverflow(window), { timeout: 10_000 }).toBeLessThanOrEqual(1)
    }
    await setWindowSize(app, 1120, 720)

    await window.getByRole('button', { name: '產生短網址' }).click()
    await expect(window.locator('.share-url.short')).toContainText(MOCK_SHORT_URL, { timeout: 15_000 })
    await expect(window.getByRole('button', { name: '重新產生短網址' })).toBeVisible()
    await expect(window.getByRole('button', { name: '複製短網址' })).toBeVisible()
    await expect(window.getByRole('button', { name: '複製原始網址' })).toBeVisible()

    const qrBeforeShort = await window.locator('.qr-frame img').getAttribute('src')

    await stubShortUrl(app, 'failure')
    await window.getByRole('button', { name: '重新產生短網址' }).click()
    await expect(window.locator('.share-error')).toBeVisible({ timeout: 15_000 })
    await expect(window.locator('.share-error')).toContainText('原始連結')
    await expect(window.getByRole('button', { name: '重試短網址' })).toBeVisible()
    await expect(window.locator('.share-url').first()).toContainText('https://')
    expect(await window.locator('.qr-frame img').getAttribute('src')).toBe(qrBeforeShort)

    await stubShortUrl(app, 'success')
    await window.getByRole('button', { name: '重試短網址' }).click()
    await expect(window.locator('.share-url.short')).toContainText(MOCK_SHORT_URL, { timeout: 15_000 })

    const qrBeforeModeSwitch = await window.locator('.qr-frame img').getAttribute('src')
    await window.locator('.tunnel-mode-select').selectOption('managed')
    await expect.poll(() => window.locator('.tunnel-mode-select').inputValue()).toBe('managed')
    await expect.poll(() => window.locator('.qr-frame img').getAttribute('src')).not.toBe(qrBeforeModeSwitch)
    await expect(window.locator('.connection-value')).toHaveText('互動服務已就緒')
    await window.locator('.tunnel-mode-select').selectOption('quick')
    await expect.poll(() => window.locator('.tunnel-mode-select').inputValue()).toBe('quick')
    await expect(window.locator('.connection-value')).toHaveText('互動服務已就緒')

    for (const viewport of [
      { width: 1120, height: 720 },
      { width: 1120, height: 650 },
    ]) {
      await setWindowSize(app, viewport.width, viewport.height)
      await expect.poll(() => verticalOverflow(window), { timeout: 10_000 }).toBeLessThanOrEqual(1)
    }
    await setWindowSize(app, 1120, 720)

    await window.getByRole('button', { name: '停止服務' }).click()
    await expect(window.locator('.connection-value')).toHaveText('互動服務未啟動')
    await expect(window.locator('.qr-frame img')).toHaveCount(0)

    await window.getByRole('link', { name: '螢光棒自訂' }).click()
    await expect.poll(() => new URL(window.url()).pathname).toBe('/waving-items')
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
    await expect.poll(() => new URL(window.url()).pathname).toBe('/waving-items')

    const themeButton = window.locator('.titlebar-button').first()
    const before = await window.locator('html').getAttribute('data-theme')
    await themeButton.click()
    await expect(window.locator('html')).not.toHaveAttribute('data-theme', before ?? '')
    await window.screenshot({ path: 'test-results/theme-toggled.png' })

    await window.getByRole('link', { name: '設定' }).click()
    await expect.poll(() => new URL(window.url()).pathname).toBe('/settings')

    await window.goto('app://fan-interactify/obs')
    await expect.poll(() => window.url()).toMatch(/\/settings#obs$/)
    await expect(window.locator('#obs')).toBeVisible()

    await window.goto('app://fan-interactify/preferences')
    await expect.poll(() => new URL(window.url()).pathname).toBe('/waving-items')

    await window.goto('app://fan-interactify/about')
    await expect.poll(() => window.url()).toMatch(/#developer$/)
    await expect(window.locator('footer#developer')).toBeVisible()

    await window.goto('app://fan-interactify/data')
    await expect.poll(() => new URL(window.url()).pathname).toBe('/settings')

    expect(errors).toEqual([])
  }
  finally {
    await app.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
