export interface TrayWindowLike {
  isDestroyed?: () => boolean
  isMinimized?: () => boolean
  restore?: () => void
  hide: () => void
  show: () => void
  focus: () => void
  setSkipTaskbar: (skip: boolean) => void
}

export function hideWindowToTray(win: TrayWindowLike | null | undefined): boolean {
  if (!win || win.isDestroyed?.()) {
    return false
  }
  win.setSkipTaskbar(true)
  win.hide()
  return true
}

export function showWindowFromTray(win: TrayWindowLike | null | undefined): boolean {
  if (!win || win.isDestroyed?.()) {
    return false
  }
  win.setSkipTaskbar(false)
  if (win.isMinimized?.()) {
    win.restore?.()
  }
  win.show()
  win.focus()
  return true
}
