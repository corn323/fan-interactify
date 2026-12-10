import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { _electron as electron, expect, test } from '@playwright/test'
import WebSocket from 'ws'

function waitForSocket(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
}

async function capturePage(
  electronApp: Awaited<ReturnType<typeof electron.launch>>,
  url: string,
  file: string,
  width: number,
  height: number,
): Promise<void> {
  const base64 = await electronApp.evaluate(async ({ BrowserWindow }, options) => {
    const win = new BrowserWindow({
      width: options.width,
      height: options.height,
      show: false,
      backgroundColor: '#0b1220',
      webPreferences: {
        offscreen: true,
      },
    })
    await win.loadURL(options.url)
    await new Promise(resolve => setTimeout(resolve, 1_200))
    const image = await win.webContents.capturePage()
    const png = image.toPNG().toString('base64')
    win.destroy()
    return png
  }, { url, width, height })
  fs.writeFileSync(file, Buffer.from(base64, 'base64'))
}

test('serves audience and OBS pages and relays motion locally', async () => {
  test.setTimeout(120_000)
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-e2e-pages-'))
  const app = await electron.launch({
    args: ['.'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      FAN_INTERACTIFY_USER_DATA_DIR: userDataDir,
    },
  })

  let socket: WebSocket | null = null
  try {
    const window = await app.firstWindow()
    await expect(window.locator('.qr-frame img')).toBeVisible({ timeout: 60_000 })

    socket = new WebSocket('ws://127.0.0.1:3001/ws')
    await waitForSocket(socket)
    socket.send(JSON.stringify({ type: 'motion', gamma: 44 }))

    await expect.poll(async () => {
      const response = await fetch('http://127.0.0.1:3002/api/state')
      const state = await response.json() as { snapshot: { devices: Array<{ rotation: number }> } }
      return state.snapshot.devices[0]?.rotation
    }).toBe(1)

    const audience = await fetch('http://127.0.0.1:3001/')
    expect(await audience.text()).toContain('揮舞螢光棒')

    const obs = await fetch('http://127.0.0.1:3001/interactionPage')
    expect(await obs.text()).toContain('obs.js')

    const publicState = await fetch('http://127.0.0.1:3001/api/state')
    expect(publicState.status).toBe(404)

    await capturePage(app, 'http://127.0.0.1:3001/interactionPage', 'test-results/obs.png', 1280, 720)
    await capturePage(app, 'http://127.0.0.1:3001/', 'test-results/audience.png', 390, 844)
  }
  finally {
    socket?.close()
    await app.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
