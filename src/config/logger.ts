// logger.ts — small console logger. Vercel captures stdout and stderr, so a
// logging framework only added cold start time (winston plus its unused
// daily rotate transport cost about 56 ms of CPU on every boot).
// Same API as before: logger.info / warn / error / debug(message, meta?).

type Level = 'error' | 'warn' | 'info' | 'debug'

const RANK: Record<Level, number> = { error: 0, warn: 1, info: 2, debug: 3 }
const isProduction = process.env.NODE_ENV === 'production'
const threshold: Level = isProduction ? 'info' : 'debug'

// Colours only for a local terminal, never in Vercel's log stream.
const useColour = !isProduction && process.stdout.isTTY
const COLOUR: Record<Level, string> = {
  error: '\x1b[31m',
  warn: '\x1b[33m',
  info: '\x1b[32m',
  debug: '\x1b[34m',
}

function describe(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function write(level: Level, message: unknown, meta?: unknown): void {
  if (RANK[level] > RANK[threshold]) return
  const time = isProduction
    ? new Date().toISOString().replace('T', ' ').slice(0, 19)
    : new Date().toTimeString().slice(0, 8)
  const tag = useColour ? `${COLOUR[level]}${level}\x1b[0m` : level
  let line = `${time} [${tag}] ${describe(message)}`
  // Errors go on their own line so the stack stays readable.
  if (meta instanceof Error) line += `\n${describe(meta)}`
  else if (meta !== undefined) line += ` ${describe(meta)}`
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

export const logger = {
  error: (message: unknown, meta?: unknown) => write('error', message, meta),
  warn: (message: unknown, meta?: unknown) => write('warn', message, meta),
  info: (message: unknown, meta?: unknown) => write('info', message, meta),
  debug: (message: unknown, meta?: unknown) => write('debug', message, meta),
}
