import { PrismaClient } from '../generated/prisma/client.js'
import { PrismaNeon } from '@prisma/adapter-neon'
import { config } from '../config/env.js'
import { retryPoolConnect } from './dbConnectRetry.js'
import { logger } from './logger.js'

// The adapter builds its own pool inside connect(); this is the one place to
// reach it, so a failed attempt to open a connection can be retried.
class RetryingPrismaNeon extends PrismaNeon {
  async connect() {
    const adapter = await super.connect()
    retryPoolConnect(adapter.underlyingDriver())
    return adapter
  }
}

// The pool listens for 'error' on idle connections itself (so a socket that dies while idle cannot crash
// the process) and drops that connection; it only reports it to this callback. Logged once, because a
// quiet instance can lose every idle socket at the same moment.
let idleErrorLogged = false
const onPoolError = (err: Error) => {
  if (idleErrorLogged) return
  idleErrorLogged = true
  logger.warn({ err }, 'Database connection dropped while idle; the pool will open a new one when needed')
}

const adapter = new RetryingPrismaNeon({
  connectionString: config.DATABASE_URL!,
  // A handshake that hangs fails after this long instead of holding the request
  // for ever. It also bounds how long a request waits for a free connection
  // when all of the pool's connections are busy.
  connectionTimeoutMillis: 15000,
  // The default of 10 s closes the connection after a short quiet spell, so the next request paid for a
  // new WebSocket, TLS and login (about 0.4 s). 60 s keeps one warm through ordinary gaps in traffic.
  idleTimeoutMillis: 60000,
}, { onPoolError })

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
