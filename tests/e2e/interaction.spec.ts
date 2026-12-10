import type { ElectronApplication, Page } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'

interface DevSession {
  token: string
  joinUrl: string
  localJoinUrl: string
  wsUrl: string
}

async function devSession(): Promise<DevSession> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch('http://127.0.0.1:3002/api/dev/session')
      if (response.ok) {
        return await response.json() as DevSession
      }
    }
    catch {
      // The service is still starting.
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('Dev session endpoint did not become ready')
}

async function openWindow(
  app: ElectronApplication,
  url: string,
  preload?: string,
): Promise<Page> {
  const windowPromise = app.waitForEvent('window')
  await app.evaluate(async ({ BrowserWindow }, options) => {
    const win = new BrowserWindow({
      width: 900,
      height: 700,
      show: false,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: false,
        sandbox: false,
        preload: options.preload,
      },
    })
    await win.loadURL(options.url)
  }, { url, preload })
  return windowPromise
}

async function state(): Promise<{ devices: Array<{ id: string, rotation: number, intensity: number }> }> {
  const response = await fetch('http://127.0.0.1:3002/api/state')
  const payload = await response.json() as { snapshot: { devices: Array<{ id: string, rotation: number, intensity: number }> } }
  return payload.snapshot
}

async function tilt(page: Page, gamma: number): Promise<void> {
  await page.evaluate((value) => {
    const event = new Event('deviceorientation')
    Object.assign(event, { gamma: value, beta: 0 })
    window.dispatchEvent(event)
  }, gamma)
}

async function closeWindow(page: Page): Promise<void> {
  try {
    await page.evaluate(() => window.close())
  }
  catch {
    // The renderer may already be closing.
  }
}

test('device orientation flows through the public WebSocket into LiveState and OBS', async () => {
  test.setTimeout(120_000)
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-e2e-interaction-'))
  const sensorPreload = path.join(process.cwd(), 'tests', 'e2e', 'fixtures', 'sensor-preload.cjs')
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

  const pages: Page[] = []
  try {
    const window = await app.firstWindow()
    await expect.poll(() => new URL(window.url()).pathname).toBe('/')
    await window.getByRole('link', { name: '設定' }).click()
    await expect.poll(() => new URL(window.url()).pathname).toBe('/settings')
    await window.getByRole('button', { name: '啟動服務' }).click()
    await expect(window.locator('.qr-frame img')).toBeVisible({ timeout: 60_000 })

    const session = await devSession()
    const obsPage = await openWindow(app, 'http://127.0.0.1:3001/interactionPage')
    const sticksPage = await openWindow(app, 'http://127.0.0.1:3001/interactionPage/?layer=sticks')
    const qrPage = await openWindow(app, 'http://127.0.0.1:3001/interactionPage/?layer=qr')
    pages.push(obsPage, sticksPage, qrPage)

    // The split sources keep the legacy combined page working while showing
    // only their own layer.
    await expect(qrPage.locator('#qr-panel')).toBeVisible({ timeout: 15_000 })
    await expect(qrPage.locator('#qr')).toHaveAttribute('src', /\/qr\.svg\?v=/)
    await expect(qrPage.locator('#stage')).toBeHidden()
    await expect(sticksPage.locator('#qr-panel')).toBeHidden()
    await expect(sticksPage.locator('#stage')).toBeVisible()

    const audienceOne = await openWindow(app, session.localJoinUrl, sensorPreload)
    pages.push(audienceOne)
    await expect(audienceOne.locator('#status-text')).toHaveText('已連線', { timeout: 15_000 })
    expect(await audienceOne.evaluate(() => navigator.maxTouchPoints)).toBe(1)

    await tilt(audienceOne, 40)
    await expect.poll(async () => (await state()).devices[0]?.rotation, { timeout: 15_000 }).toBe(1)
    await expect.poll(async () => obsPage.evaluate(() => {
      return document.querySelector('#stage .device img')?.getAttribute('style') ?? ''
    }), { timeout: 15_000 }).toContain('rotate(18deg)')

    await window.getByRole('link', { name: '螢光棒自訂' }).click()
    await expect.poll(() => window.url()).toMatch(/\/waving-items$/)
    await window.locator('input[type="color"]').evaluate((element) => {
      const input = element as HTMLInputElement
      input.value = '#c58e9d'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await expect.poll(async () => {
      const response = await fetch('http://127.0.0.1:3002/api/display-settings')
      const display = await response.json() as { color: string }
      return display.color
    }, { timeout: 15_000 }).toBe('#c58e9d')
    await expect.poll(async () => obsPage.evaluate(() => {
      return document.documentElement.style.getPropertyValue('--stick-color')
    }), { timeout: 15_000 }).toBe('#c58e9d')
    await expect.poll(async () => audienceOne.evaluate(() => {
      return document.querySelector('#stick')?.getAttribute('style') ?? ''
    }), { timeout: 15_000 }).toContain('--stick-color: #c58e9d')

    const syncedAsset = await fetch('http://127.0.0.1:3002/assets/waving-item')
    expect(syncedAsset.headers.get('content-type')).toContain('image/png')

    await tilt(audienceOne, -40)
    await expect.poll(async () => (await state()).devices[0]?.rotation, { timeout: 15_000 }).toBe(-1)
    await expect.poll(async () => obsPage.evaluate(() => {
      return document.querySelector('#stage .device img')?.getAttribute('style') ?? ''
    }), { timeout: 15_000 }).toContain('rotate(-18deg)')

    await tilt(audienceOne, 0)
    await expect.poll(async () => (await state()).devices[0]?.rotation, { timeout: 15_000 }).toBe(0)
    await expect.poll(async () => obsPage.evaluate(() => {
      return document.querySelector('#stage .device img')?.getAttribute('style') ?? ''
    }), { timeout: 15_000 }).toContain('rotate(0deg)')

    const audienceTwo = await openWindow(app, session.localJoinUrl, sensorPreload)
    pages.push(audienceTwo)
    await expect(audienceTwo.locator('#status-text')).toHaveText('已連線', { timeout: 15_000 })
    await tilt(audienceTwo, 30)

    await expect.poll(async () => (await state()).devices.length, { timeout: 15_000 }).toBe(2)
    await expect.poll(async () => obsPage.evaluate(() => {
      return document.querySelectorAll('#stage .device').length
    }), { timeout: 15_000 }).toBe(2)
    await expect.poll(async () => sticksPage.evaluate(() => {
      return document.querySelectorAll('#stage .device').length
    }), { timeout: 15_000 }).toBe(2)
    await expect.poll(async () => qrPage.evaluate(() => {
      return document.querySelectorAll('#stage .device').length
    }), { timeout: 15_000 }).toBe(0)
    await expect.poll(async () => obsPage.evaluate(() => {
      const styles = Array.from(document.querySelectorAll('#stage .device img')).map(image => image.getAttribute('style') ?? '')
      return new Set(styles).size
    }), { timeout: 15_000 }).toBe(2)

    await closeWindow(audienceTwo)
    await expect.poll(async () => (await state()).devices.length, { timeout: 15_000 }).toBe(1)
    await expect.poll(async () => obsPage.evaluate(() => {
      return document.querySelectorAll('#stage .device').length
    }), { timeout: 15_000 }).toBe(1)

    await closeWindow(audienceOne)
    await expect.poll(async () => (await state()).devices.length, { timeout: 15_000 }).toBe(0)
    await expect.poll(async () => obsPage.evaluate(() => {
      return document.querySelectorAll('#stage .device').length
    }), { timeout: 15_000 }).toBe(0)
  }
  finally {
    for (const page of pages) {
      await closeWindow(page).catch(() => {})
    }
    await app.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
