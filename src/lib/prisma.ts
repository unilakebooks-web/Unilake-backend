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

// Joined loading is switched on in the schema so that the session poll can read a book in one query,
// which makes it the default for every read that includes a relation. Every other read keeps the
// strategy it always had (one query per relation) unless it asks for a join itself.
const OPERATIONS_WITH_STRATEGY = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'create',
  'update',
  'upsert',
  'delete',
])

// Typed as the plain client on purpose: the extended client's type is not accepted where a
// Prisma.TransactionClient is expected, and nothing here adds methods or fields.
export const prisma = new PrismaClient({ adapter }).$extends({
  query: {
    $allModels: {
      $allOperations({ operation, args, query }) {
        const a = args as Record<string, unknown> | undefined
        if (
          a &&
          OPERATIONS_WITH_STRATEGY.has(operation) &&
          (a.include || a.select) &&
          a.relationLoadStrategy === undefined
        ) {
          a.relationLoadStrategy = 'query'
        }
        return query(args)
      },
    },
  },
}) as unknown as PrismaClient
