// Creates any index declared in a schema that the database does not have yet.
// Run once after adding an index, against each database:
//   npm run db:indexes                       (uses MONGO_URI from .env)
//   MONGO_URI="<production uri>" npm run db:indexes
// createIndexes only ever adds, it never drops an index, so it is safe to rerun.
import 'dotenv/config'
import mongoose from 'mongoose'
import '../models/Product'
import '../models/Order'
import '../models/User'
import '../models/Invoice'
import '../models/InvoiceSettings'
import '../models/Discount'
import '../models/ShippingSettings'
import '../models/Partner'
import '../models/ContentPost'
import '../models/StarterSetLead'
import '../models/NewsletterSubscriber'
import '../models/b2b/B2BOrg'

async function main(): Promise<void> {
  const uri = process.env.MONGO_URI
  if (!uri) throw new Error('MONGO_URI is not set.')
  await mongoose.connect(uri, { autoIndex: false, serverSelectionTimeoutMS: 10000 })
  for (const name of mongoose.modelNames()) {
    const model = mongoose.model(name)
    await model.createIndexes()
    const count = (await model.listIndexes()).length
    console.log(`${name}: ${count} indexes in place`)
  }
  await mongoose.disconnect()
}

main().catch((err) => {
  console.error('Index sync failed:', err)
  process.exit(1)
})
