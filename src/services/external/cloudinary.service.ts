import {
  cloudinaryCredentials,
  signCloudinaryParams,
  type CloudinaryCredentials,
} from '../../config/cloudinary'
import { ApiError } from '../../errors/apiError'

// ── Guards: every public method asserts keys so a missing env fails meaningfully, not as an opaque 401 from Cloudinary. ──
const REQUIRED_KEYS = [
  'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET',
] as const

// ApiError (not a bare Error) so the admin sees an actionable message
// instead of a generic 500 when the deployment is missing the keys.
// A single CLOUDINARY_URL also satisfies the check, see config/cloudinary.ts.
function assertCloudinaryEnv(): CloudinaryCredentials {
  const credentials = cloudinaryCredentials()
  if (credentials) return credentials
  const missing = REQUIRED_KEYS.filter((key) => !process.env[key])
  throw new ApiError(
    500,
    `Image uploads are not configured on this server. Missing environment variables: ${missing.join(', ')} (or set CLOUDINARY_URL).`,
  )
}

const TIMEOUT_MS = 60_000

/** Signed POST to Cloudinary's API. Error bodies look like
 *  { error: { message } }, surfaced so the admin sees the real reason. */
async function cloudinaryPost(
  credentials: CloudinaryCredentials,
  action: 'upload' | 'destroy',
  params: Record<string, string | number | undefined>,
  file?: { buffer: Buffer; mimetype?: string },
): Promise<Record<string, any>> {
  const timestamp = Math.floor(Date.now() / 1000)
  const signed: Record<string, string | number | undefined> = { ...params, timestamp }
  const form = new FormData()
  for (const [key, value] of Object.entries(signed)) {
    if (value !== undefined && value !== '') form.append(key, String(value))
  }
  form.append('api_key', credentials.apiKey)
  form.append('signature', signCloudinaryParams(signed, credentials.apiSecret))
  if (file) {
    form.append(
      'file',
      new Blob([new Uint8Array(file.buffer)], {
        type: file.mimetype ?? 'application/octet-stream',
      }),
    )
  }
  const res = await fetch(
    `https://api.cloudinary.com/v1_1/${credentials.cloudName}/image/${action}`,
    { method: 'POST', body: form, signal: AbortSignal.timeout(TIMEOUT_MS) },
  )
  const json = (await res.json().catch(() => null)) as Record<string, any> | null
  if (!res.ok || !json || json.error) {
    const message = json?.error?.message ?? `Cloudinary ${action} returned ${res.status}`
    throw new ApiError(502, `Image ${action === 'upload' ? 'upload' : 'delete'} failed: ${message}`)
  }
  return json
}

export interface CloudinaryUploadResult {
  url: string
  publicId: string
  width: number
  height: number
  format: string
  bytes: number
}

export interface CloudinaryUploadOptions {
  /** Full folder path, e.g. `mensa/products/my-cycoo`. */
  folder: string
  /** Optional explicit public_id (without folder prefix). When omitted,
   *  Cloudinary auto generates one. */
  publicId?: string
  /** Source mimetype, used as the format hint. */
  mimetype?: string
}

export const cloudinaryService = {
  /** Uploads a buffer straight from memory, pairs with Multer memoryStorage so files never hit disk. */
  async upload(buffer: Buffer, options: CloudinaryUploadOptions): Promise<CloudinaryUploadResult> {
    const credentials = assertCloudinaryEnv()
    const result = await cloudinaryPost(
      credentials,
      'upload',
      {
        folder: options.folder,
        public_id: options.publicId,
        format: options.mimetype?.split('/')[1],
      },
      { buffer, mimetype: options.mimetype },
    )
    return {
      url: result.secure_url,
      publicId: result.public_id,
      width: result.width,
      height: result.height,
      format: result.format,
      bytes: result.bytes,
    }
  },

  /** Deletes by full public_id. Safe for missing assets, Cloudinary returns not found without throwing. */
  async delete(publicId: string): Promise<void> {
    const credentials = assertCloudinaryEnv()
    await cloudinaryPost(credentials, 'destroy', { public_id: publicId })
  },
}

// ── Folder convention helpers (locked in Phase 1 of the brief) ────────
export const cloudinaryFolders = {
  product: (slug: string) => `mensa/products/${slug}`,
  contentJournal: (slug: string) => `mensa/content/journal/${slug}`,
  contentEducation: (slug: string) => `mensa/content/education/${slug}`,
  contentCovers: () => 'mensa/content/covers',
  brand: () => 'mensa/brand',
}
