import { Router } from 'express'
import * as contentController from '../controllers/content.controller'
import { validateContentSlugParam, validateListContent } from '../validations/content.validation'
import { publicCache } from '../middlewares/publicCache'

const router = Router()

// Journal and education posts change rarely, so they cache for 5 minutes.
router.get('/', validateListContent, publicCache(300), contentController.listPublicContent)
router.get(
  '/:slug',
  validateContentSlugParam,
  publicCache(300),
  contentController.getPublicContentBySlug,
)

export default router
