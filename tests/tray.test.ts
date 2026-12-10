import type { Menu, NativeImage } from 'electron'
import type { TrayLike, TrayMenuItem } from '../electron/tray'
import { describe, expect, it, vi } from 'vitest'
import { createTrayController } from '../electron/tray'
import { hideWindowToTray, showWindowFromTray } from '../electron/windowVisibility'

const icon = {} as NativeImage

function fakeTray() {
  const listeners = new Map<string, () => void>()
  const tray: TrayLike = {
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    on: vi.fn((event, listener) => {
      listeners.set(event, listener)
    }),
    destroy: vi.fn(),
  }
  return { tray, listeners }
}

describe('createTrayController', () => {
  it('creates a tray with open and quit actions', () => {
    const { tray, listeners } = fakeTray()
    let template: TrayMenuItem[] = []
    const onShow = vi.fn()
    const onQuit = vi.fn()

    const controller = createTrayController({
      createTray: () => tray,
      buildMenu: (items) => {
        template = items
        return { items } as unknown as Menu
      },
      icon,
      onShow,
      onQuit,
    })

    expect(controller).not.toBeNull()
    expect(tray.setToolTip).toHaveBeenCalledWith('Fan-Interactify')
    expect(template.map(item => item.label ?? item.type)).toEqual([
      '開啟 Fan-Interactify',
      'separator',
      '結束程式',
    ])

    template[0]?.click?.()
    expect(onShow).toHaveBeenCalledTimes(1)

    template[2]?.click?.()
    expect(onQuit).toHaveBeenCalledTimes(1)

    listeners.get('click')?.()
    listeners.get('double-click')?.()
    expect(onShow).toHaveBeenCalledTimes(3)

    controller?.destroy()
    expect(tray.destroy).toHaveBeenCalledTimes(1)
  })

  it('returns null instead of crashing when the tray cannot be created', () => {
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
    }
    const controller = createTrayController({
      createTray: () => {
        throw new Error('no tray')
      },
      buildMenu: () => null,
      icon,
      onShow: () => {},
      onQuit: () => {},
      logger,
    })

    expect(controller).toBeNull()
    expect(logger.warn).toHaveBeenCalled()
  })
})

describe('window visibility', () => {
  function fakeWindow(overrides: Record<string, unknown> = {}) {
    return {
      hide: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      setSkipTaskbar: vi.fn(),
      isDestroyed: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      restore: vi.fn(),
      ...overrides,
    }
  }

  it('hides the window from the taskbar', () => {
    const win = fakeWindow()
    expect(hideWindowToTray(win)).toBe(true)
    expect(win.setSkipTaskbar).toHaveBeenCalledWith(true)
    expect(win.hide).toHaveBeenCalledTimes(1)
  })

  it('shows and restores the window', () => {
    const win = fakeWindow({
      isMinimized: vi.fn(() => true),
    })
    expect(showWindowFromTray(win)).toBe(true)
    expect(win.setSkipTaskbar).toHaveBeenCalledWith(false)
    expect(win.restore).toHaveBeenCalledTimes(1)
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.focus).toHaveBeenCalledTimes(1)
  })

  it('does nothing for missing or destroyed windows', () => {
    const destroyed = fakeWindow({
      isDestroyed: vi.fn(() => true),
    })
    expect(hideWindowToTray(null)).toBe(false)
    expect(hideWindowToTray(destroyed)).toBe(false)
    expect(showWindowFromTray(destroyed)).toBe(false)
    expect(destroyed.show).not.toHaveBeenCalled()
  })
})
