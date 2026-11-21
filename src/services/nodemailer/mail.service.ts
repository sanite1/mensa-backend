import fs from 'fs'
import path from 'path'
import Handlebars from 'handlebars'
import { transporter } from './nodemailer'
import { logger } from '../../config/logger'

const TEMPLATES_DIR = path.join(__dirname, 'templates')
const PARTIALS_DIR = path.join(TEMPLATES_DIR, '_partials')

// ── Register every file in _partials/ as a Handlebars partial at module
//    load. Filename (without extension) is the partial name. ──
function registerPartials(): void {
  if (!fs.existsSync(PARTIALS_DIR)) return
  for (const file of fs.readdirSync(PARTIALS_DIR)) {
    if (!file.endsWith('.handlebars') && !file.endsWith('.hbs')) continue
    const name = file.replace(/\.(handlebars|hbs)$/, '')
    const src = fs.readFileSync(path.join(PARTIALS_DIR, file), 'utf-8')
    Handlebars.registerPartial(name, src)
  }
}
registerPartials()

// Compiled once per instance. Re-reading and re-compiling the template on
// every email was wasted work, the files never change at runtime.
const compiledTemplates = new Map<string, HandlebarsTemplateDelegate>()

function compile(templateName: string, data: Record<string, unknown>): string {
  let template = compiledTemplates.get(templateName)
  if (!template) {
    const filePath = path.join(TEMPLATES_DIR, `${templateName}.handlebars`)
    template = Handlebars.compile(fs.readFileSync(filePath, 'utf-8'))
    compiledTemplates.set(templateName, template)
  }
  return template(data)
}

export async function sendMail(opts: {
  to: string
  subject: string
  template: string
  data: Record<string, unknown>
  attachments?: Array<{ filename: string; path: string; contentType?: string }>
  /** Optional Reply-To header. Useful for forwarded inbound messages
   *  (e.g. the contact form) so support can hit Reply and respond to
   *  the original sender, not the brand mailbox. */
  replyTo?: string
}): Promise<void> {
  try {
    const html = compile(opts.template, opts.data)

    const info = await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to: opts.to,
      subject: opts.subject,
      html,
      attachments: opts.attachments,
      replyTo: opts.replyTo,
    })
    logger.info(
      `Email sent: template=${opts.template} to=${opts.to} messageId=${info.messageId ?? '?'} accepted=${(info.accepted ?? []).length} rejected=${(info.rejected ?? []).length}`,
    )
    if ((info.rejected ?? []).length > 0) {
      logger.warn(`Email rejected addresses for ${opts.template}: ${JSON.stringify(info.rejected)}`)
    }
  } catch (err) {
    // Log the SMTP side reason, most "no email arrived" reports trace to a bad app password or a From address the SMTP account does not own (Zoho rejects those with 553 relaying disallowed).
    const e = err as { message?: string; code?: string; response?: string }
    logger.error(
      `Email failed: template=${opts.template} to=${opts.to} code=${e.code ?? '?'} msg=${e.message ?? '?'} resp=${e.response ?? '?'}`,
    )
    // Don't throw — email failures should not break the transaction
  }
}
