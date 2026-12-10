import fs from 'node:fs'
import path from 'node:path'

type LogLevel = 'debug' | 'info' | 'warn' | 'error'

let logFile: string | null = null

export function initLogger(userDataDir: string): void {
  const logDir = path.join(userDataDir, 'logs')
  fs.mkdirSync(logDir, { recursive: true })
  logFile = path.join(logDir, 'app.log')
  try {
    const stat = fs.statSync(logFile)
    if (stat.size > 2 * 1024 * 1024) {
      fs.renameSync(logFile, `${logFile}.1`)
    }
  }
  catch {
    // The log file does not exist yet.
  }
}

function write(level: LogLevel, message: string, extra?: unknown): void {
  const stamp = new Date().toISOString()
  const suffix = extra === undefined
    ? ''
    : ` ${safeStringify(extra)}`
  const line = `[${stamp}] [${level.toUpperCase()}] ${message}${suffix}`
  if (level === 'error') {
    console.error(line)
  }
  else if (level === 'warn') {
    console.warn(line)
  }
  else {
    console.log(line)
  }

  if (!logFile) {
    return
  }
  fs.appendFile(logFile, `${line}\n`, () => {
    // Logging must never crash the app.
  })
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value)
  }
  catch {
    return String(value)
  }
}

export const logger = {
  debug: (message: string, extra?: unknown) => write('debug', message, extra),
  info: (message: string, extra?: unknown) => write('info', message, extra),
  warn: (message: string, extra?: unknown) => write('warn', message, extra),
  error: (message: string, extra?: unknown) => write('error', message, extra),
}

export type Logger = typeof logger
