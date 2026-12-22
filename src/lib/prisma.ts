import { PrismaClient } from '../generated/prisma/client.js'
import { PrismaNeon } from '@prisma/adapter-neon'
import { config } from '../config/env.js'
import { retryPoolConnect } from './dbConnectRetry.js'

// The adapter builds its own pool inside connect(); this is the one place to
// reach it, so a failed attempt to open a connection can be retried.
class RetryingPrismaNeon extends PrismaNeon {
  async connect() {
    const adapter = await super.connect()
    retryPoolConnect(adapter.underlyingDriver())
    return adapter
  }
}

const adapter = new RetryingPrismaNeon({
  connectionString: config.DATABASE_URL!,
  // A handshake that hangs fails after this long and is retried, instead of
  // holding the request for ever.
  connectionTimeoutMillis: 8000,
})

export const prisma = new PrismaClient({ adapter })
