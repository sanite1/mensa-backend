// publicCache — lets Vercel's CDN serve repeat storefront reads without
// invoking the function. s-maxage is what the CDN honours (plain max-age only
// reaches the browser). The header is only added to successful responses, so
// a 404, 429 or 500 is never cached. Only use on routes that never read
// req.user: the cached copy is shared by every visitor.
import type { RequestHandler } from 'express'

export const publicCache =
  (seconds: number): RequestHandler =>
  (_req, res, next) => {
    const json = res.json.bind(res)
    res.json = (body) => {
      if (res.statusCode < 400) {
        res.set(
          'Cache-Control',
          `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${seconds * 5}`,
        )
      }
      return json(body)
    }
    next()
  }
