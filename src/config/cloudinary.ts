// Cloudinary credentials and request signing, without the SDK (its import
// cost about 60 ms of CPU on every cold start, for two API calls).
// Prefer the single CLOUDINARY_URL (cloudinary://key:secret@cloud), one value
// to paste means fewer signature mismatches. Fall back to the three explicit
// vars. Values are trimmed because pasted env values often pick up stray
// whitespace that silently breaks request signing.
import crypto from 'crypto'

export interface CloudinaryCredentials {
  cloudName: string
  apiKey: string
  apiSecret: string
}

/** Reads credentials per call so a late loaded env var is still picked up.
 *  Returns null when nothing usable is configured. */
export function cloudinaryCredentials(): CloudinaryCredentials | null {
  const url = process.env.CLOUDINARY_URL?.trim()
  if (url) {
    const match = /^cloudinary:\/\/([^:]+):([^@]+)@(.+)$/.exec(url)
    if (match) {
      return {
        apiKey: decodeURIComponent(match[1]),
        apiSecret: decodeURIComponent(match[2]),
        cloudName: match[3].replace(/\/+$/, ''),
      }
    }
  }
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim()
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim()
  const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim()
  if (!cloudName || !apiKey || !apiSecret) return null
  return { cloudName, apiKey, apiSecret }
}

/** Cloudinary's signature (version 2, what the official SDK sends): the
 *  signed params sorted by name, each written as key=value with any & in it
 *  escaped to %26, joined with &, the API secret appended, then SHA-1.
 *  Empty values are skipped, exactly as the SDK does. */
export function signCloudinaryParams(
  params: Record<string, string | number | undefined>,
  apiSecret: string,
): string {
  const toSign = Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== '')
    .sort((a, b) => a.localeCompare(b))
    .map((key) => `${key}=${params[key]}`.replace(/&/g, '%26'))
    .join('&')
  return crypto
    .createHash('sha1')
    .update(toSign + apiSecret)
    .digest('hex')
}
