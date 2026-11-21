// Paystack service — env keys asserted at call time, not import, so the app
// boots without Paystack configured. Uses the built in fetch (axios cost
// about 50 ms of CPU on every cold start for three simple JSON calls).
import crypto from 'crypto'
import { assertEnv } from '../../config/validateEnv'

const REQUIRED_KEYS = ['PAYSTACK_SECRET_KEY'] as const

const BASE_URL = 'https://api.paystack.co'
const TIMEOUT_MS = 15_000

/** JSON call to Paystack. Throws on any non 2xx, like axios did, with
 *  Paystack's own message when it sends one. */
async function paystackRequest<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      // Rebuilt per request so a late loaded env var is still picked up.
      Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const json = (await res.json().catch(() => null)) as { message?: string } | null
  if (!res.ok) {
    throw new Error(
      `Paystack ${method} ${path} failed (${res.status}): ${json?.message ?? res.statusText}`,
    )
  }
  return json as T
}

export interface PaystackInitResult {
  authorizationUrl: string
  accessCode: string
  reference: string
}

export interface PaystackVerifyResult {
  status: string
  amount: number
  email: string
  reference: string
  paidAt?: Date
}

interface PaystackEnvelope<T> {
  data: T
}

export const paystackService = {
  async initializeTransaction(input: {
    email: string
    amountKobo: number
    reference: string
    callbackUrl?: string
    metadata?: Record<string, unknown>
  }): Promise<PaystackInitResult> {
    assertEnv([...REQUIRED_KEYS], 'Paystack')
    const { data } = await paystackRequest<
      PaystackEnvelope<{ authorization_url: string; access_code: string; reference: string }>
    >('POST', '/transaction/initialize', {
      email: input.email,
      amount: input.amountKobo,
      reference: input.reference,
      currency: 'NGN',
      callback_url: input.callbackUrl,
      metadata: input.metadata,
    })
    return {
      authorizationUrl: data.authorization_url,
      accessCode: data.access_code,
      reference: data.reference,
    }
  },

  async verifyTransaction(reference: string): Promise<PaystackVerifyResult> {
    assertEnv([...REQUIRED_KEYS], 'Paystack')
    const { data } = await paystackRequest<
      PaystackEnvelope<{
        status: string
        amount: number
        customer?: { email?: string }
        reference: string
        paid_at?: string | null
      }>
    >('GET', `/transaction/verify/${encodeURIComponent(reference)}`)
    return {
      status: data.status,
      amount: data.amount,
      email: data.customer?.email ?? '',
      reference: data.reference,
      paidAt: data.paid_at ? new Date(data.paid_at) : undefined,
    }
  },

  async refund(transactionId: string, amountKobo?: number): Promise<void> {
    assertEnv([...REQUIRED_KEYS], 'Paystack')
    await paystackRequest('POST', '/refund', {
      transaction: transactionId,
      ...(amountKobo !== undefined ? { amount: amountKobo } : {}),
    })
  },

  /** Verify a webhook signature, HMAC SHA512 of the raw body with the secret key (Paystack has no separate webhook secret), compared in constant time. Returns false when the key or header is missing, caller should still 200 so Paystack stops retrying. */
  verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean {
    const secret = process.env.PAYSTACK_SECRET_KEY
    if (!secret || !signature) return false
    const expected = crypto.createHmac('sha512', secret).update(rawBody).digest('hex')
    // Equal-length buffers required by timingSafeEqual.
    if (expected.length !== signature.length) return false
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
  },
}
