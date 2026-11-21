// order.service.ts — business logic for the checkout and order lifecycle: line snapshots, stock reservation, Paystack init, webhook reconciliation, Sendbox shipments, emails.
// Stock is decremented atomically at initialize, then confirmed on charge.success or restored on failure, so two customers can't race for the last unit.

import type { FilterQuery } from 'mongoose'
import { Types } from 'mongoose'

import { Order } from '../models/Order'
import { Product } from '../models/Product'
import { ApiError } from '../errors/apiError'
import { ApiResponse } from '../errors/apiResponse'
import { mintOrderNumber } from '../helpers/orderNumber'
import { paystackService } from './external/paystack.service'
import { sendboxService } from './external/sendbox.service'
import { sendMail } from './nodemailer/mail.service'
import {
  assertDiscountEligible,
  computeDiscountKobo,
  findUsableDiscountByCode,
  releaseRedemptionByCode,
  reserveRedemptionByCode,
} from './discount.service'
import {
  accrueCommissionOnOrderPaid,
  markCommissionAvailableForOrder,
  resolveActivePartnerByCode,
  reverseCommissionForOrder,
} from './partner.service'
import { markLeadCodeRedeemedService, markLeadOrderedService } from './lead.service'
import { invalidateCustomerListCache } from './admin.service'
import { formatEtaDays, quoteShippingOptions } from './shipping.service'
import { logger } from '../config/logger'
import type {
  CheckoutLineInput,
  FulfilmentStatus,
  InitializeCheckoutInput,
  InitializeCheckoutResult,
  IOrder,
  IOrderAddress,
  IOrderLine,
  ListOrdersQuery,
  ListOrdersResult,
  OrderFacets,
  OrderDocument,
  ShippingRateOption,
  ShippingRatesInput,
  UpdateOrderFulfilmentInput,
} from '../interfaces/order.interface'
import type { ProductDocument } from '../interfaces/product.interface'

const DEFAULT_PAGE_SIZE = 24
const MAX_PAGE_SIZE = 100
const ESTIMATED_PARCEL_KG = 1.0 // simple placeholder; refine later from variants

// ─── Shared helpers ────────────────────────────────────────────────

interface SnapshottedLine {
  product: ProductDocument
  variant: ProductDocument['variants'][number]
  line: Omit<IOrderLine, '_id'>
}

/** Loads every product in the cart with one query, keyed by id. Lean: the
 *  callers only read fields and ids. Malformed ids are skipped here and
 *  rejected by the callers in their usual order. */
async function loadCartProducts(
  inputs: CheckoutLineInput[],
): Promise<Map<string, ProductDocument>> {
  const ids = [...new Set(inputs.map((i) => i.productId))].filter((id) =>
    Types.ObjectId.isValid(id),
  )
  const products = (await Product.find({
    _id: { $in: ids },
  }).lean()) as unknown as ProductDocument[]
  return new Map(products.map((p) => [String(p._id), p]))
}

/** Look up each cart line against the catalogue and build the snapshot we
 *  freeze on the order. Validates product/variant existence + active state
 *  + stock availability. */
async function snapshotLines(inputs: CheckoutLineInput[]): Promise<SnapshottedLine[]> {
  const snapshots: SnapshottedLine[] = []
  const productsById = await loadCartProducts(inputs)

  for (const input of inputs) {
    if (input.qty < 1) {
      throw new ApiError(422, 'Each line must order at least 1 unit.')
    }
    if (!Types.ObjectId.isValid(input.productId) || !Types.ObjectId.isValid(input.variantId)) {
      throw new ApiError(422, 'Malformed product or variant id.')
    }
    const product = productsById.get(input.productId) ?? null
    if (!product || !product.isActive) {
      throw new ApiError(404, 'One of the items in your bag is no longer available.')
    }
    // Admin-controlled sold-out override blocks checkout even if stockCount > 0.
    if (product.isSoldOut) {
      throw new ApiError(
        409,
        `"${product.name}" is sold out right now. Remove it from your bag to continue.`,
      )
    }
    const variant = product.variants.find((v) => String(v._id) === input.variantId)
    if (!variant || !variant.isActive) {
      throw new ApiError(404, 'One of the selected options is no longer available.')
    }
    if (variant.stockCount < input.qty) {
      throw new ApiError(
        409,
        `Only ${variant.stockCount} of "${product.name}" left in your selection.`,
      )
    }

    const unitPrice = variant.b2cPriceOverride ?? product.salePrice ?? product.basePriceB2C
    const heroImage = (product.images ?? []).find((img) => img.order === 0) ?? product.images[0]
    const optionTypes = product.optionTypes ?? []
    const variantLabel =
      optionTypes.length === 0
        ? product.name
        : optionTypes
            .map((t) => variant.options?.[t])
            .filter((v): v is string => typeof v === 'string' && v.length > 0)
            .join(' · ')

    snapshots.push({
      product,
      variant,
      line: {
        productId: product._id,
        variantId: variant._id as Types.ObjectId,
        sku: variant.sku,
        productName: product.name,
        variantLabel,
        imageUrl: heroImage?.url,
        slug: product.slug,
        unitPrice,
        qty: input.qty,
        lineTotal: unitPrice * input.qty,
      },
    })
  }

  return snapshots
}

/** Atomically decrement stock for each line. If any line fails (e.g. another
 *  request reserved the last unit between snapshot and reserve), restore the
 *  ones we already decremented and surface a 409. */
async function reserveStock(snapshots: SnapshottedLine[]): Promise<void> {
  const reserved: { productId: Types.ObjectId; variantId: Types.ObjectId; qty: number }[] = []
  for (const { product, variant, line } of snapshots) {
    const result = await Product.updateOne(
      {
        _id: product._id,
        'variants._id': variant._id,
        'variants.stockCount': { $gte: line.qty },
      },
      { $inc: { 'variants.$.stockCount': -line.qty } },
    )
    if (result.modifiedCount === 0) {
      // Rollback previously reserved lines.
      for (const r of reserved) {
        await Product.updateOne(
          { _id: r.productId, 'variants._id': r.variantId },
          { $inc: { 'variants.$.stockCount': r.qty } },
        )
      }
      throw new ApiError(409, `Stock changed while we were preparing your order. Please try again.`)
    }
    reserved.push({
      productId: product._id,
      variantId: variant._id as Types.ObjectId,
      qty: line.qty,
    })
  }
}

/** Inverse of reserveStock. Used when a checkout fails after reservation. */
async function restoreStockFor(lines: IOrderLine[]): Promise<void> {
  for (const line of lines) {
    await Product.updateOne(
      { _id: line.productId, 'variants._id': line.variantId },
      { $inc: { 'variants.$.stockCount': line.qty } },
    )
  }
}

/** Lenient subtotal for the rates quote: sums what it can and skips broken
 *  lines, so a stock hiccup never blocks showing delivery options. The
 *  strict snapshot at initialize recomputes the same number for valid carts,
 *  which keeps the free delivery threshold consistent across both calls. */
async function computeSubtotalLenient(lines: CheckoutLineInput[]): Promise<number> {
  let subtotal = 0
  const productsById = await loadCartProducts(lines)
  for (const line of lines) {
    if (line.qty < 1 || !Types.ObjectId.isValid(line.productId)) continue
    const product = productsById.get(line.productId) ?? null
    if (!product || !product.isActive) continue
    const variant = product.variants.find((v) => String(v._id) === line.variantId)
    if (!variant) continue
    const unitPrice = variant.b2cPriceOverride ?? product.salePrice ?? product.basePriceB2C
    subtotal += unitPrice * line.qty
  }
  return subtotal
}

// ─── Public: shipping rates ───────────────────────────────────────
// Options come from the admin managed shipping settings. An empty list is a
// valid answer, it means no option covers the destination state.
export const getShippingRatesService = async (
  input: ShippingRatesInput,
): Promise<ApiResponse<{ options: ShippingRateOption[] }>> => {
  if (input.lines.length === 0) {
    throw new ApiError(400, 'No items in cart.')
  }
  if (!input.destination.state) {
    throw new ApiError(422, 'Delivery state is required.')
  }

  const subtotal = await computeSubtotalLenient(input.lines)
  const quotes = await quoteShippingOptions({
    state: input.destination.state,
    subtotalKobo: subtotal,
  })

  const options: ShippingRateOption[] = quotes.map((q) => ({
    method: q.id,
    name: q.name,
    eta: formatEtaDays(q.etaMinDays, q.etaMaxDays),
    amount: q.feeKobo,
  }))

  return new ApiResponse(200, 'OK.', { options })
}

// ─── Public: initialize checkout ──────────────────────────────────
export const initializeCheckoutService = async (
  input: InitializeCheckoutInput,
  userId: string | null,
): Promise<ApiResponse<InitializeCheckoutResult>> => {
  const publicKey = process.env.PAYSTACK_PUBLIC_KEY
  if (!publicKey) {
    throw new ApiError(500, 'Payments are not configured. Please contact support.')
  }

  // 1. Snapshot lines + validate availability.
  const snapshots = await snapshotLines(input.lines)
  const subtotal = snapshots.reduce((sum, s) => sum + s.line.lineTotal, 0)
  if (subtotal <= 0) {
    throw new ApiError(422, 'Order subtotal is zero.')
  }

  // 2. Verify the delivery option and amount the client sent against the
  //    same admin managed settings the rates quote used. Prevents tampering
  //    with the price and catches settings edits mid checkout.
  const quotes = await quoteShippingOptions({
    state: input.address.state,
    subtotalKobo: subtotal,
  })
  const matchingRate = quotes.find(
    (q) => q.id === input.shippingMethod && q.feeKobo === input.shippingAmount,
  )
  if (!matchingRate) {
    throw new ApiError(
      422,
      'The selected delivery option is no longer available. Refresh and pick again.',
    )
  }

  // 3. Resolve the discount code (if any) and compute totals.
  let discountKobo = 0
  let appliedDiscountCode: string | null = null
  const rawCode = input.discountCode?.trim()
  if (rawCode) {
    const discount = await findUsableDiscountByCode(rawCode)
    if (discount) {
      // Personal codes: the checkout email must match and no line may
      // exceed the unit cap. Same rules the preview already applied.
      assertDiscountEligible(discount, { email: input.customerEmail, lines: input.lines })
      discountKobo = computeDiscountKobo(discount, subtotal)
      appliedDiscountCode = discount.code
    }
  }
  const shippingKobo = matchingRate.feeKobo
  const totals = {
    subtotal,
    shipping: shippingKobo,
    discount: discountKobo,
    total: Math.max(0, subtotal + shippingKobo - discountKobo),
  }
  if (totals.total <= 0) {
    throw new ApiError(
      422,
      'This discount would bring the total to zero. Please use a smaller code or remove items.',
    )
  }

  // 4. Reserve stock atomically.
  await reserveStock(snapshots)

  // 4b. Reserve one redemption of the discount code, race safe: if the cap was hit since preview, refuse before persisting and release stock.
  let discountReserved = false
  if (appliedDiscountCode) {
    discountReserved = await reserveRedemptionByCode(appliedDiscountCode)
    if (!discountReserved) {
      await restoreStockFor(snapshots.map((s) => s.line as IOrderLine))
      throw new ApiError(
        409,
        `Code "${appliedDiscountCode}" just hit its usage limit. Try again without it.`,
      )
    }
  }

  let order: OrderDocument | null = null
  try {
    // 5. Mint number + persist pending order.
    const orderNumber = await mintOrderNumber()
    const address: IOrderAddress = {
      fullName: input.address.fullName,
      phone: input.address.phone,
      line1: input.address.line1,
      line2: input.address.line2,
      city: input.address.city,
      state: input.address.state,
      country: input.address.country || 'NG',
      postal: input.address.postal,
    }
    // Resolve referral code (silently drops invalid / inactive codes —
    // we never break checkout because of a stale ref cookie).
    let appliedReferralCode: string | null = null
    if (input.referralCode?.trim()) {
      const partner = await resolveActivePartnerByCode(input.referralCode)
      if (partner) appliedReferralCode = partner.referralCode ?? null
    }

    order = (await Order.create({
      orderNumber,
      source: 'web',
      userId: userId ? new Types.ObjectId(userId) : null,
      customerEmail: input.customerEmail.toLowerCase().trim(),
      customerPhone: input.customerPhone.trim(),
      lines: snapshots.map((s) => s.line),
      address,
      totals,
      payment: { status: 'pending', reference: orderNumber },
      fulfilment: {
        status: 'pending',
        shippingMethod: matchingRate.id,
        // Snapshot the option's label and ETA, the settings can change later.
        shippingLabel: matchingRate.name,
        shippingEtaMinDays: matchingRate.etaMinDays,
        shippingEtaMaxDays: matchingRate.etaMaxDays,
      },
      discountCode: appliedDiscountCode ?? undefined,
      referralCode: appliedReferralCode,
    })) as OrderDocument

    // 6. Initialize Paystack transaction.
    const init = await paystackService.initializeTransaction({
      email: order.customerEmail,
      amountKobo: totals.total,
      reference: orderNumber,
      callbackUrl: `${process.env.FRONTEND_PLATFORM_URL}/checkout/confirmation/${orderNumber}`,
      metadata: { orderNumber, userId: userId ?? null },
    })

    order.payment.accessCode = init.accessCode
    order.payment.authorizationUrl = init.authorizationUrl
    await order.save()

    return new ApiResponse(201, 'Checkout initialized.', {
      orderNumber,
      reference: orderNumber,
      accessCode: init.accessCode,
      authorizationUrl: init.authorizationUrl,
      amount: totals.total,
      publicKey,
    })
  } catch (err) {
    // Rollback the stock reservation on any failure after we reserved.
    await restoreStockFor(snapshots.map((s) => s.line as IOrderLine))
    // Release the discount redemption too — order never made it to paid.
    if (discountReserved && appliedDiscountCode) {
      await releaseRedemptionByCode(appliedDiscountCode)
    }
    // If the order was persisted before the failure, mark it failed for audit.
    if (order) {
      order.payment.status = 'failed'
      await order.save()
    }
    throw err
  }
}

// ─── Webhook reconciliation ───────────────────────────────────────

/** Mark an order paid and fire downstream side effects. Idempotent on already paid orders. The signed webhook is the trust boundary, a lagging verify response is logged but tolerated, we only refuse when the verified amount is LESS than what was owed. */
export const markOrderPaidService = async (
  reference: string,
  paystackPayload?: Record<string, unknown>,
): Promise<void> => {
  logger.info(`[markOrderPaid] start ref=${reference}`)
  const order = (await Order.findOne({ orderNumber: reference })) as OrderDocument | null
  if (!order) {
    logger.warn(
      `[markOrderPaid] No order with orderNumber=${reference}. ` +
        `Either the customer paid via a non-Mensa Paystack link, or our ` +
        `/checkout/initialize never persisted the order.`,
    )
    return
  }
  if (order.payment.status === 'paid') {
    logger.info(`[markOrderPaid] ${reference} already paid; idempotent skip.`)
    return
  }
  logger.info(
    `[markOrderPaid] order=${reference} status=${order.payment.status} expectedKobo=${order.totals.total}`,
  )

  // Defense in depth: cross-check against Paystack's own record. Failures
  // are logged but do not block the email — the signed webhook is enough.
  try {
    const verify = await paystackService.verifyTransaction(reference)
    logger.info(`[markOrderPaid] verify result status=${verify.status} amount=${verify.amount}`)
    if (verify.status !== 'success') {
      logger.warn(
        `[markOrderPaid] Verify status is '${verify.status}' for ${reference}. ` +
          `Trusting the signed webhook and proceeding.`,
      )
    }
    if (verify.amount < order.totals.total) {
      logger.error(
        `[markOrderPaid] UNDERPAID for ${reference}: expected ${order.totals.total}, got ${verify.amount}. Refusing to mark paid.`,
      )
      return
    }
  } catch (err) {
    logger.error(`[markOrderPaid] verifyTransaction call failed for ${reference}`, err)
    // Proceed on the signed webhook alone.
  }

  order.payment.status = 'paid'
  order.payment.paidAt = new Date()
  if (paystackPayload) order.payment.lastWebhookPayload = paystackPayload
  order.fulfilment.status = 'processing'

  // Legacy: pre settings orders stored method 'sendbox' and get an automatic
  // shipment. New orders carry an admin defined option id, fulfilment is
  // handled manually through the admin order flow.
  if (order.fulfilment.shippingMethod === 'sendbox') {
    try {
      const shipment = await sendboxService.createShipment({
        reference: order.orderNumber,
        serviceId: 'nationwide-stub', // real serviceId would be persisted at init time
        recipientName: order.address.fullName,
        recipientPhone: order.address.phone,
        recipientAddress: [order.address.line1, order.address.line2].filter(Boolean).join(', '),
        recipientState: order.address.state,
        recipientCity: order.address.city,
        weightKg: ESTIMATED_PARCEL_KG,
      })
      order.fulfilment.trackingCode = shipment.trackingNumber
      order.fulfilment.trackingUrl = sendboxService.trackingUrl(shipment.trackingNumber)
      logger.info(`[markOrderPaid] sendbox shipment created tracking=${shipment.trackingNumber}`)
    } catch (err) {
      logger.error(`[Sendbox] Shipment failed for ${order.orderNumber}`, err)
      // Order stays in 'processing' so admin can recreate the shipment.
    }
  }

  await order.save()
  logger.info(`[markOrderPaid] saved order=${reference} as paid. Sending email…`)
  // A new paying customer, or new spend on an existing one.
  invalidateCustomerListCache()

  // Accrue partner commission (pending until delivery). Best-effort:
  // any failure is logged but never reverts the payment.
  try {
    await accrueCommissionOnOrderPaid(order)
  } catch (err) {
    logger.error(`[markOrderPaid] commission accrual failed for ${reference}`, err)
  }

  // Fire confirmation email. sendMail catches its own errors so broken SMTP never blocks the webhook 200, but log here for end to end visibility.
  try {
    // Spread Mongoose subdoc fields into a plain object, Handlebars nested property access can return undefined through the subdoc getter proxy.
    const addressPlain = {
      fullName: order.address.fullName ?? '',
      phone: order.address.phone ?? '',
      line1: order.address.line1 ?? '',
      line2: order.address.line2 ?? '',
      city: order.address.city ?? '',
      state: order.address.state ?? '',
      country: order.address.country ?? '',
      postal: order.address.postal ?? '',
    }

    await sendMail({
      to: order.customerEmail,
      subject: `Your Mensa order ${order.orderNumber}`,
      template: 'orderConfirmation',
      data: {
        orderNumber: order.orderNumber,
        customerName: (addressPlain.fullName || 'there').split(' ')[0],
        lines: order.lines.map((l) => ({
          name: l.productName,
          variant: l.variantLabel,
          qty: l.qty,
          lineTotal: formatNaira(l.lineTotal),
        })),
        subtotal: formatNaira(order.totals.subtotal),
        shipping: formatNaira(order.totals.shipping),
        total: formatNaira(order.totals.total),
        address: addressPlain,
        trackingUrl: `${process.env.FRONTEND_PLATFORM_URL}/checkout/confirmation/${order.orderNumber}`,
      },
    })
    logger.info(`[markOrderPaid] confirmation email dispatched to=${order.customerEmail}`)
  } catch (err) {
    // Should not happen — sendMail swallows internally — but belt and braces.
    logger.error(`[markOrderPaid] sendMail threw unexpectedly`, err)
  }

  // Notify the admin inbox so new orders surface without polling. Best effort like the customer email, a broken alert must never block the webhook.
  try {
    const adminTo =
      process.env.ADMIN_NOTIFICATION_EMAIL ?? process.env.SUPPORT_EMAIL ?? process.env.SMTP_FROM
    if (!adminTo) {
      logger.warn('[markOrderPaid] no admin notification address configured; skipping alert.')
    } else {
      const addressLine = [
        order.address.line1,
        order.address.line2,
        order.address.city,
        order.address.state,
        order.address.country,
      ]
        .filter(Boolean)
        .join(', ')

      await sendMail({
        to: adminTo,
        subject: `[Order] ${order.orderNumber} · ${formatNaira(order.totals.total)} · ${order.address.fullName ?? order.customerEmail}`,
        template: 'orderAdminAlert',
        data: {
          orderNumber: order.orderNumber,
          paidAt: new Date().toLocaleString('en-NG', {
            dateStyle: 'medium',
            timeStyle: 'short',
          }),
          customerName: order.address.fullName || order.customerEmail,
          customerEmail: order.customerEmail,
          phone: order.address.phone || null,
          deliveryAddress: addressLine,
          discountCode: order.discountCode || null,
          lines: order.lines.map((l) => ({
            name: l.productName,
            variant: l.variantLabel,
            qty: l.qty,
            lineTotal: formatNaira(l.lineTotal),
          })),
          subtotal: formatNaira(order.totals.subtotal),
          shipping: formatNaira(order.totals.shipping),
          total: formatNaira(order.totals.total),
          adminOrderUrl: `${process.env.FRONTEND_ADMIN_URL}/orders/${order._id}`,
        },
      })
      logger.info(`[markOrderPaid] admin alert dispatched to=${adminTo}`)
    }
  } catch (err) {
    logger.error(`[markOrderPaid] admin alert threw unexpectedly`, err)
  }

  // Convert a starter set finder lead with this email. Best effort, a lead
  // bookkeeping failure must never block the webhook.
  try {
    await markLeadOrderedService(order.customerEmail, order.orderNumber)
    if (order.discountCode) {
      await markLeadCodeRedeemedService(order.discountCode, order.orderNumber)
    }
  } catch (err) {
    logger.error(`[markOrderPaid] lead conversion update failed for ${reference}`, err)
  }
}

/** Mark an order as failed and release the stock it reserved. */
export const markOrderFailedService = async (reference: string): Promise<void> => {
  const order = (await Order.findOne({ orderNumber: reference })) as OrderDocument | null
  if (!order) return
  if (order.payment.status !== 'pending') return
  order.payment.status = 'failed'
  await order.save()
  await restoreStockFor(order.lines)
  if (order.discountCode) {
    await releaseRedemptionByCode(order.discountCode)
  }

  // Best-effort notify the customer so they know they have not been charged.
  await sendMail({
    to: order.customerEmail,
    subject: `Your Mensa order ${order.orderNumber}`,
    template: 'orderFailed',
    data: {
      orderNumber: order.orderNumber,
      retryUrl: `${process.env.FRONTEND_PLATFORM_URL}/checkout`,
    },
  })
}

/** Verify on return: ask Paystack transaction/verify directly and reconcile locally, because the redirect can beat the webhook (or the webhook may never land). Idempotent and safe to expose publicly, Paystack stays the source of truth for the reference. */
export const verifyAndReconcileOrderService = async (
  reference: string,
): Promise<ApiResponse<{ order: OrderDocument }>> => {
  logger.info(`[verifyAndReconcile] start ref=${reference}`)
  const order = (await Order.findOne({ orderNumber: reference })) as OrderDocument | null
  if (!order) throw new ApiError(404, 'Order not found.')

  if (order.payment.status === 'paid') {
    logger.info(`[verifyAndReconcile] ${reference} already paid; returning.`)
    return new ApiResponse(200, 'OK.', { order })
  }

  try {
    const verify = await paystackService.verifyTransaction(reference)
    logger.info(`[verifyAndReconcile] paystack status=${verify.status} amount=${verify.amount}`)
    if (verify.status === 'success') {
      if (verify.amount < order.totals.total) {
        logger.error(
          `[verifyAndReconcile] UNDERPAID ${reference}: expected ${order.totals.total}, got ${verify.amount}.`,
        )
        throw new ApiError(400, 'Payment amount does not match the order total.')
      }
      // Idempotent: shared with the webhook path. Marks paid + shipment + email.
      await markOrderPaidService(reference, { source: 'verify-on-return' })
    } else if (verify.status === 'failed' || verify.status === 'abandoned') {
      await markOrderFailedService(reference)
    }
    // 'pending' or anything else: leave the order alone; frontend keeps polling.
  } catch (err) {
    if (err instanceof ApiError) throw err
    logger.error(`[verifyAndReconcile] paystack verify failed for ${reference}`, err)
    // Don't surface as a hard error — the webhook may still resolve it.
  }

  const refreshed = (await Order.findOne({ orderNumber: reference })) as OrderDocument | null
  if (!refreshed) throw new ApiError(404, 'Order not found.')
  return new ApiResponse(200, 'OK.', { order: refreshed })
}

// ─── Reads ────────────────────────────────────────────────────────

export const listMyOrdersService = async (
  userId: string,
  query: ListOrdersQuery,
): Promise<ApiResponse<ListOrdersResult>> => {
  const page = Math.max(1, query.page ?? 1)
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, query.pageSize ?? DEFAULT_PAGE_SIZE))
  const filter: FilterQuery<IOrder> = { userId: new Types.ObjectId(userId) }
  if (query.paymentStatus) filter['payment.status'] = query.paymentStatus
  if (query.fulfilmentStatus) filter['fulfilment.status'] = query.fulfilmentStatus

  const [items, total] = await Promise.all([
    Order.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize) as unknown as Promise<OrderDocument[]>,
    Order.countDocuments(filter),
  ])

  return new ApiResponse(200, 'OK.', {
    items,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  })
}

export const getMyOrderService = async (
  userId: string,
  orderId: string,
): Promise<ApiResponse<{ order: OrderDocument }>> => {
  if (!Types.ObjectId.isValid(orderId)) {
    throw new ApiError(404, 'Order not found.')
  }
  const order = (await Order.findOne({
    _id: orderId,
    userId: new Types.ObjectId(userId),
  })) as OrderDocument | null
  if (!order) throw new ApiError(404, 'Order not found.')
  return new ApiResponse(200, 'OK.', { order })
}

export const trackOrderService = async (
  orderNumber: string,
  email: string,
): Promise<ApiResponse<{ order: OrderDocument }>> => {
  const order = (await Order.findOne({
    orderNumber: orderNumber.trim(),
    customerEmail: email.toLowerCase().trim(),
  })) as OrderDocument | null
  if (!order) {
    throw new ApiError(404, 'No order matches that number and email combination.')
  }
  return new ApiResponse(200, 'OK.', { order })
}

// ─── Admin reads ──────────────────────────────────────────────────

/** Every distinct state and delivery option across all orders, so the
 *  column filters offer real values rather than just the loaded page. */
export const adminOrderFacetsService = async (): Promise<ApiResponse<OrderFacets>> => {
  const [rawStates, rawLabels, rawMethods] = await Promise.all([
    Order.distinct('address.state') as Promise<unknown[]>,
    Order.distinct('fulfilment.shippingLabel') as Promise<unknown[]>,
    Order.distinct('fulfilment.shippingMethod') as Promise<unknown[]>,
  ])
  const clean = (values: unknown[]): string[] =>
    values.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)

  const states = clean(rawStates).sort((a, b) => a.localeCompare(b))
  const legacy = clean(rawMethods)
    .map((m) => LEGACY_SHIPPING_LABEL[m])
    .filter((label): label is string => !!label)
  const deliveries = Array.from(new Set([...clean(rawLabels), ...legacy])).sort((a, b) =>
    a.localeCompare(b),
  )
  return new ApiResponse(200, 'OK.', { states, deliveries })
}

/** Labels for orders created before delivery options carried a name. */
const LEGACY_SHIPPING_LABEL: Record<string, string> = {
  inhouse: 'In house rider',
  sendbox: 'Sendbox nationwide',
}

const splitList = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)

export const adminListOrdersService = async (
  query: ListOrdersQuery,
): Promise<ApiResponse<ListOrdersResult>> => {
  const page = Math.max(1, query.page ?? 1)
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, query.pageSize ?? DEFAULT_PAGE_SIZE))
  const filter: FilterQuery<IOrder> = {}
  if (query.paymentStatus) filter['payment.status'] = query.paymentStatus
  if (query.fulfilmentStatus) filter['fulfilment.status'] = query.fulfilmentStatus

  // Multi selects from the column filters. Each narrows independently.
  const paymentStatuses = splitList(query.paymentStatuses)
  if (paymentStatuses.length > 0) filter['payment.status'] = { $in: paymentStatuses }
  const fulfilmentStatuses = splitList(query.fulfilmentStatuses)
  if (fulfilmentStatuses.length > 0) filter['fulfilment.status'] = { $in: fulfilmentStatuses }
  const states = splitList(query.states)
  if (states.length > 0) filter['address.state'] = { $in: states }
  const deliveries = splitList(query.deliveries)
  if (deliveries.length > 0) {
    // Match the snapshotted label, or the legacy method for old orders.
    const legacyMethods = Object.entries(LEGACY_SHIPPING_LABEL)
      .filter(([, label]) => deliveries.includes(label))
      .map(([method]) => method)
    filter.$or = [
      { 'fulfilment.shippingLabel': { $in: deliveries } },
      ...(legacyMethods.length > 0
        ? [
            {
              'fulfilment.shippingLabel': { $in: [null, ''] },
              'fulfilment.shippingMethod': { $in: legacyMethods },
            },
          ]
        : []),
    ]
  }

  const [items, total] = await Promise.all([
    // Lean, and without the stored Paystack payload (about a third of the
    // response). The order detail page still returns everything.
    Order.find(filter)
      .select('-__v -payment.lastWebhookPayload')
      .sort({ createdAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    Order.countDocuments(filter),
  ])

  return new ApiResponse(200, 'OK.', {
    // Restore what hydration used to add: the id virtual, and the referralCode
    // default for orders created before that field existed.
    items: items.map((o) => ({
      ...o,
      referralCode: o.referralCode ?? null,
      id: String(o._id),
    })) as unknown as OrderDocument[],
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  })
}

/* ─── Admin: get a single order by id ─────────────────────────────── */
export const adminGetOrderService = async (
  orderId: string,
): Promise<ApiResponse<{ order: OrderDocument }>> => {
  if (!Types.ObjectId.isValid(orderId)) {
    throw new ApiError(404, 'Order not found.')
  }
  const order = (await Order.findById(orderId)) as OrderDocument | null
  if (!order) throw new ApiError(404, 'Order not found.')
  return new ApiResponse(200, 'OK.', { order })
}

/* ─── Admin: update fulfilment ────────────────────────────────────── */

/** Forward only fulfilment state machine, cancelled is a sink from any pre shipped state. Array order defines allowed transitions, cancelled and delivered are terminal. */
const FULFILMENT_ORDER: FulfilmentStatus[] = ['pending', 'processing', 'shipped', 'delivered']

function canTransitionFulfilment(from: FulfilmentStatus, to: FulfilmentStatus): boolean {
  if (from === to) return false // no-op transitions are an admin mistake
  if (from === 'delivered' || from === 'cancelled') return false
  if (to === 'cancelled') return from !== 'shipped' // can't cancel after it left the studio
  const fromIdx = FULFILMENT_ORDER.indexOf(from)
  const toIdx = FULFILMENT_ORDER.indexOf(to)
  if (fromIdx === -1 || toIdx === -1) return false
  return toIdx > fromIdx
}

export const adminUpdateOrderFulfilmentService = async (
  orderId: string,
  input: UpdateOrderFulfilmentInput,
  actorUserId: string | null,
): Promise<ApiResponse<{ order: OrderDocument }>> => {
  if (!Types.ObjectId.isValid(orderId)) {
    throw new ApiError(404, 'Order not found.')
  }
  const order = (await Order.findById(orderId)) as OrderDocument | null
  if (!order) throw new ApiError(404, 'Order not found.')

  // Cannot fulfil what wasn't paid for. Refunds are a separate flow.
  if (input.status !== 'cancelled' && order.payment.status !== 'paid') {
    throw new ApiError(
      409,
      'This order has not been paid. Wait for payment before updating fulfilment.',
    )
  }

  if (!canTransitionFulfilment(order.fulfilment.status, input.status)) {
    throw new ApiError(409, `Cannot move from "${order.fulfilment.status}" to "${input.status}".`)
  }

  const now = new Date()
  order.fulfilment.status = input.status

  if (input.status === 'shipped') {
    order.fulfilment.shippedAt = now
    // Manual tracking input overrides whatever Sendbox stub set, so
    // admin can correct or fill in for in-house rider orders.
    if (input.trackingCode?.trim()) {
      order.fulfilment.trackingCode = input.trackingCode.trim()
    }
    if (input.trackingUrl?.trim()) {
      order.fulfilment.trackingUrl = input.trackingUrl.trim()
    }
  }

  if (input.status === 'delivered') {
    order.fulfilment.deliveredAt = now
    // Flip the partner commission from pending to available so it
    // counts towards the cashable balance.
    try {
      await markCommissionAvailableForOrder(order)
    } catch (err) {
      logger.error(`[adminUpdateFulfilment] commission flip failed for ${order.orderNumber}`, err)
    }
  }

  if (input.status === 'cancelled') {
    await restoreStockFor(order.lines)
    if (order.discountCode) {
      await releaseRedemptionByCode(order.discountCode)
    }
    // Reverse any partner commission (whether pending or already
    // available — partner shouldn't earn on a cancelled order).
    try {
      await reverseCommissionForOrder(order, 'order cancelled')
    } catch (err) {
      logger.error(
        `[adminUpdateFulfilment] commission reverse failed for ${order.orderNumber}`,
        err,
      )
    }
    logger.info(`[adminUpdateFulfilment] cancelled ${order.orderNumber}; stock restored.`)
  }

  if (input.note?.trim()) {
    const stamp = now.toISOString()
    const author = actorUserId ?? 'admin'
    const line = `[${stamp}] ${author}: ${input.note.trim()}`
    order.internalNotes = order.internalNotes ? `${order.internalNotes}\n${line}` : line
  }

  await order.save()
  logger.info(`[adminUpdateFulfilment] order=${order.orderNumber} → ${input.status}`)

  // Side effects after persist so a failed email never rolls back the
  // status change.
  if (input.status === 'shipped') {
    try {
      await sendMail({
        to: order.customerEmail,
        subject: `Your Mensa order ${order.orderNumber} is on its way`,
        template: 'orderShipped',
        data: {
          orderNumber: order.orderNumber,
          customerName: (order.address.fullName ?? '').split(' ')[0] || 'there',
          trackingCode: order.fulfilment.trackingCode ?? '',
          // Prefer the courier tracking URL, else deep link our own tracker prefilled with the order number and email.
          trackingUrl:
            order.fulfilment.trackingUrl ??
            `${process.env.FRONTEND_PLATFORM_URL}/orders/track?orderNumber=${encodeURIComponent(order.orderNumber)}&email=${encodeURIComponent(order.customerEmail)}`,
        },
      })
    } catch (err) {
      logger.error(`[adminUpdateFulfilment] orderShipped email threw for ${order.orderNumber}`, err)
    }
  }

  return new ApiResponse(200, 'Order updated.', { order })
}

// ─── Local helpers ────────────────────────────────────────────────

function formatNaira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString('en-NG')}`
}
