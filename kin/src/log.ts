/** Lightweight bounded rotating file logger for `<dataDir>/kin.log`. */
import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024
export const DEFAULT_LOG_MAX_FILES = 2

export type LogLevel = 'INFO' | 'WARN' | 'ERROR'

export interface RotatingLog {
  write(level: LogLevel, message: string): void
}

/**
 * Create a bounded rotating log writer (`kin.log` + `kin.log.1`, default 2 × 5 MiB).
 * Best-effort: filesystem errors never throw into the runtime.
 */
export function createRotatingLog(
  filePath: string,
  maxBytes = DEFAULT_LOG_MAX_BYTES,
  maxFiles = DEFAULT_LOG_MAX_FILES,
): RotatingLog {
  let size: number | undefined
  let dirReady = false

  const ensureSize = () => {
    if (size !== undefined) return
    try {
      size = existsSync(filePath) ? statSync(filePath).size : 0
    } catch {
      size = 0
    }
  }

  const rotate = () => {
    const backups = Math.max(1, maxFiles - 1)
    for (let i = backups; i >= 1; i--) {
      const from = i === 1 ? filePath : `${filePath}.${i - 1}`
      const to = `${filePath}.${i}`
      if (!existsSync(from)) continue
      try {
        renameSync(from, to)
      } catch {}
    }
    size = 0
  }

  return {
    write(level, message) {
      try {
        if (!dirReady) {
          mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
          dirReady = true
        }
        const line = `${new Date().toISOString()} [${level}] ${message.replace(/\r?\n/g, ' ')}\n`
        const bytes = Buffer.byteLength(line, 'utf8')
        ensureSize()
        if (size! > 0 && size! + bytes > maxBytes) rotate()
        const existed = existsSync(filePath)
        appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 })
        if (!existed) {
          try { chmodSync(filePath, 0o600) } catch {}
        }
        size = (size ?? 0) + bytes
      } catch {
        // Logging must never crash runtime execution.
      }
    },
  }
}
