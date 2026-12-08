import { Redis } from '@upstash/redis'

/**
 * Upstash Redis holds what changes every few seconds (the latest location of each trip, the
 * locations not yet archived, tracking tokens and access checks) so Postgres, billed by the time
 * its compute is awake, can sleep between real uses. The Vercel Marketplace integration sets the
 * KV_* names; UPSTASH_REDIS_* works too. Without either (tests, a local setup without Redis), every
 * caller falls back to Postgres and behaves as before.
 */
function createRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN
  if (!url || !token) return null
  return new Redis({ url, token, retry: { retries: 2 } })
}

export const redis = createRedis()

/**
 * Runs a Redis operation. Without Redis, or when it fails, answers undefined so the caller falls
 * back to Postgres: Redis is an optimization, never the only way to serve a request.
 */
export async function tryRedis<T>(operation: (client: Redis) => Promise<T>): Promise<T | undefined> {
  if (!redis) return undefined
  try {
    return await operation(redis)
  } catch (error) {
    console.error('[redis]', error)
    return undefined
  }
}
