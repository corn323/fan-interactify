import type { Menu, NativeImage } from 'electron'

export interface TrayMenuItem {
  type?: 'separator'
  label?: string
  click?: () => void
}

export interface TrayLike {
  setToolTip: (toolTip: string) => void
  setContextMenu: (menu: Menu | null) => void
  on: (event: 'click' | 'double-click', listener: () => void) => void
  destroy: () => void
}

export interface TrayControllerOptions {
  createTray: (icon: NativeImage) => TrayLike
  buildMenu: (template: TrayMenuItem[]) => Menu | null
  icon: NativeImage
  onShow: () => void
  onQuit: () => void
  logger?: {
    info: (message: string, extra?: unknown) => void
    warn: (message: string, extra?: unknown) => void
  }
  tooltip?: string
}

export interface TrayController {
  destroy: () => void
}

export function createTrayController(options: TrayControllerOptions): TrayController | null {
  let tray: TrayLike
  try {
    tray = options.createTray(options.icon)
  }
  catch (error) {
    options.logger?.warn('無法建立系統匣圖示', {
      message: error instanceof Error
        ? error.message
        : String(error),
    })
    return null
  }

  const show = (): void => {
    options.onShow()
  }
  const quit = (): void => {
    options.onQuit()
  }

  tray.setToolTip(options.tooltip ?? 'Fan-Interactify')
  tray.setContextMenu(options.buildMenu([
    { label: '開啟 Fan-Interactify', click: show },
    { type: 'separator' },
    { label: '結束程式', click: quit },
  ]))
  tray.on('click', show)
  tray.on('double-click', show)

  options.logger?.info('系統匣圖示已建立')

  return {
    destroy: () => {
      try {
        tray.destroy()
      }
      catch {
        // The tray may already be destroyed while the app exits.
      }
    },
  }
}
