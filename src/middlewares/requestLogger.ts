import type { Request, Response, NextFunction } from 'express'
import { logger } from '../config/logger'

// Requests slower than this show up as a warning in production logs. Errors
// are already logged with their stack by globalErrorHandler, so they are not
// repeated here. Everything else is debug, which production does not print.
const SLOW_REQUEST_MS = 1000

export function requestLogger(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now()
  res.on('finish', () => {
    const ms = Date.now() - start
    const line = `${req.method} ${req.originalUrl} → ${res.statusCode} (${ms}ms)`
    if (ms >= SLOW_REQUEST_MS) logger.warn(`[slow] ${line}`)
    else logger.debug(line)
  })
  next()
}
