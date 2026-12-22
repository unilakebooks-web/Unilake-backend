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
  // A handshake that hangs fails after this long instead of holding the request
  // for ever. It also bounds how long a request waits for a free connection
  // when all of the pool's connections are busy.
  connectionTimeoutMillis: 15000,
})

export const prisma = new PrismaClient({ adapter })
