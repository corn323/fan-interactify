import type { ElectronApplication, Page } from '@playwright/test'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'
import WebSocket from 'ws'
import { makeTestPng } from '../pngFixture'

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

async function stubImageDialog(app: ElectronApplication, filePath: string): Promise<void> {
  await app.evaluate(({ dialog }, selected) => {
    const target = dialog as unknown as {
      showOpenDialog: () => Promise<{ canceled: boolean, filePaths: string[] }>
    }
    target.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [selected],
    })
  }, filePath)
}

async function setWindowSize(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height)
  }, { width, height })
}

async function groupCenterOffset(page: Page): Promise<number> {
  return page.evaluate(() => {
    const content = document.querySelector('.app-content')?.getBoundingClientRect()
    const group = document.querySelector('.waving-group')?.getBoundingClientRect()
    if (!content || !group) {
      return 999
    }
    return Math.abs((group.top + group.bottom) / 2 - (content.top + content.bottom) / 2)
  })
}

test('imports PNG and WebP waving items, rejects invalid files, and persists the choice', async () => {
  test.setTimeout(180_000)
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-e2e-waving-'))
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-e2e-images-'))
  const sensorPreload = path.join(process.cwd(), 'tests', 'e2e', 'fixtures', 'sensor-preload.cjs')
  const pngPath = path.join(workDir, 'custom.png')
  const webpPath = path.join(workDir, 'custom.webp')
  const invalidPath = path.join(workDir, 'invalid.png')
  fs.writeFileSync(pngPath, makeTestPng(64, 96))
  fs.writeFileSync(invalidPath, 'this is not an image')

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

    await window.getByRole('link', { name: '螢光棒自訂' }).click()
    await expect.poll(() => new URL(window.url()).pathname).toBe('/waving-items')
    await expect(window.getByRole('button', { name: '愛心應援棒' })).toHaveCount(0)
    await expect(window.getByRole('button', { name: '星星魔法棒' })).toHaveCount(0)
    await expect(window.getByRole('button', { name: '應援扇' })).toHaveCount(0)

    await expect.poll(() => groupCenterOffset(window), { timeout: 10_000 }).toBeLessThanOrEqual(10)

    await setWindowSize(app, 1120, 650)
    const compactLayout = await window.evaluate(() => {
      const content = document.querySelector('.app-content')
      const group = document.querySelector('.waving-group')?.getBoundingClientRect()
      if (!content || !group) {
        return { overflow: -1, groupTop: -1, contentTop: -1 }
      }
      return {
        overflow: content.scrollHeight - content.clientHeight,
        groupTop: group.top,
        contentTop: content.getBoundingClientRect().top,
      }
    })
    expect(compactLayout.groupTop).toBeGreaterThanOrEqual(compactLayout.contentTop)
    if (compactLayout.overflow <= 1) {
      await expect.poll(() => groupCenterOffset(window)).toBeLessThanOrEqual(10)
    }
    else {
      expect(compactLayout.overflow).toBeGreaterThan(0)
    }
    await setWindowSize(app, 1120, 720)

    const session = await devSession()
    const obsPage = await openWindow(app, 'http://127.0.0.1:3001/interactionPage')
    pages.push(obsPage)
    const audiencePage = await openWindow(app, session.localJoinUrl, sensorPreload)
    pages.push(audiencePage)

    await stubImageDialog(app, pngPath)
    await window.getByRole('button', { name: '匯入自訂圖片（PNG / WebP）' }).click()
    await expect(window.getByRole('button', { name: '自訂圖片', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(window.locator('.preview-stick')).toHaveAttribute('src', /^data:image\/png;base64,/)

    const pngAsset = await fetch('http://127.0.0.1:3001/assets/waving-item')
    expect(pngAsset.headers.get('content-type')).toContain('image/png')
    expect(Buffer.from(await pngAsset.arrayBuffer()).equals(fs.readFileSync(pngPath))).toBe(true)

    await expect.poll(async () => obsPage.evaluate(() => {
      return document.querySelector('#stage .device img')?.getAttribute('src') ?? ''
    }), { timeout: 15_000 }).toContain('/assets/waving-item')
    await expect.poll(async () => audiencePage.evaluate(() => {
      return document.querySelector('#stick')?.getAttribute('src') ?? ''
    }), { timeout: 15_000 }).toContain('/assets/waving-item')

    const webpBase64 = await window.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 72
      canvas.height = 108
      const context = canvas.getContext('2d')
      if (!context) {
        throw new Error('canvas unavailable')
      }
      context.fillStyle = '#c58e9d'
      context.fillRect(26, 6, 20, 88)
      return canvas.toDataURL('image/webp').split(',')[1] ?? ''
    })
    expect(webpBase64.length).toBeGreaterThan(100)
    fs.writeFileSync(webpPath, Buffer.from(webpBase64, 'base64'))

    await stubImageDialog(app, webpPath)
    await window.getByRole('button', { name: '更換圖片' }).click()
    await expect(window.locator('.preview-stick')).toHaveAttribute('src', /^data:image\/webp;base64,/)
    const webpAsset = await fetch('http://127.0.0.1:3002/assets/waving-item')
    expect(webpAsset.headers.get('content-type')).toContain('image/webp')

    await stubImageDialog(app, invalidPath)
    await window.getByRole('button', { name: '更換圖片' }).click()
    await expect(window.locator('.control-error')).toContainText('只支援透明背景的 PNG 或 WebP 圖片。')
    await expect(window.locator('.preview-stick')).toHaveAttribute('src', /^data:image\/webp;base64,/)

    await window.reload()
    await expect(window.getByRole('button', { name: '自訂圖片', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(window.locator('.preview-stick')).toHaveAttribute('src', /^data:image\/webp;base64,/)

    await window.getByRole('link', { name: '設定' }).click()
    await expect.poll(() => window.url()).toMatch(/\/settings$/)
    await window.getByRole('button', { name: '停止服務' }).click()
    await expect(window.locator('.connection-value')).toHaveText('互動服務未啟動')
    await window.getByRole('button', { name: '啟動服務' }).click()
    await expect(window.locator('.connection-value')).toHaveText('互動服務已就緒', { timeout: 60_000 })

    const display = await (await fetch('http://127.0.0.1:3001/api/display-settings')).json() as { preset: string }
    expect(display.preset).toBe('custom')

    const socket = new WebSocket('ws://127.0.0.1:3002/live')
    const presets: string[] = []
    // Attach the listener before the socket opens: the server sends `init`
    // immediately, and an event with no listener would be lost.
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as { type: string, display?: { preset: string } }
      if (message.type === 'init' && message.display) {
        presets.push(message.display.preset)
      }
      else if (message.type === 'display' && message.display) {
        presets.push(message.display.preset)
      }
    })
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('open', () => resolve())
        socket.once('error', reject)
      })
      await expect.poll(() => presets[0], { timeout: 10_000 }).toBe('custom')
      await window.getByRole('link', { name: '螢光棒自訂' }).click()
      await expect(window.getByRole('button', { name: '經典螢光棒' })).toBeVisible()
      await window.getByRole('button', { name: '經典螢光棒' }).click()
      await expect.poll(() => presets.at(-1), { timeout: 10_000 }).toBe('classic')
    }
    finally {
      socket.close()
    }
  }
  finally {
    for (const page of pages) {
      try {
        await page.evaluate(() => window.close())
      }
      catch {
        // The renderer may already be closing.
      }
    }
    await app.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
    fs.rmSync(workDir, { recursive: true, force: true })
  }
})
