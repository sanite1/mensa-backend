import mongoose from 'mongoose'
import { logger } from './logger'

export async function connectDB(): Promise<void> {
  const uri = process.env.MONGO_URI!

  mongoose.connection.on('connected', () => logger.info('MongoDB connected'))
  mongoose.connection.on('error', (err) => logger.error('MongoDB error', err))
  mongoose.connection.on('disconnected', () => logger.warn('MongoDB disconnected'))

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 5000,
    // Mongoose re-sends a create index command for every index of every model
    // on each boot. In production that cost about 390 ms of CPU per cold
    // start for indexes that already exist. Indexes are created once instead,
    // with `npm run db:indexes`, whenever a schema gains a new index. Local
    // development keeps automatic creation.
    autoIndex: process.env.NODE_ENV !== 'production',
  })
}
