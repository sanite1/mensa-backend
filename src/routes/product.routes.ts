import { Router } from 'express'
import * as controller from '../controllers/product.controller'
import { publicReadLimiter } from '../middlewares/rateLimiter'
import { publicCache } from '../middlewares/publicCache'
import { validateListProducts, validateProductSlugParam } from '../validations/product.validation'

const router = Router()

// ── Public storefront routes ───────────────────────────────────────
// Edge cached for 60 s: an admin edit reaches visitors within a minute, and
// checkout re-checks price and stock on the server so nothing can oversell.
router.get('/', publicReadLimiter, validateListProducts, publicCache(60), controller.listProducts)
router.get(
  '/:slug',
  publicReadLimiter,
  validateProductSlugParam,
  publicCache(60),
  controller.getProductBySlug,
)

export default router
