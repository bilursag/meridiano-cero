import { createHash, randomBytes } from 'node:crypto'
import type { TripStatus } from '@prisma/client'
import { prisma } from '@/lib/db'
import { redis, tryRedis } from '@/lib/redis'
import { ApiError } from '@/lib/api/errors'

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

export type LiveTrackingToken = {
  id: string
  tripId: string
  clerkUserId: string
  trip: { id: string; status: TripStatus; startDate: Date; endDate: Date }
}

type CachedToken = Omit<LiveTrackingToken, 'trip'> & {
  trip: { id: string; status: TripStatus; startDate: number; endDate: number }
}

/**
 * A live token is remembered in Redis so each batch of locations doesn't wake Postgres. Revoking
 * or replacing a token forgets it right away; the expiry only bounds how long a trip status
 * changed elsewhere (finished from the panel) can go unseen here.
 */
const TOKEN_TTL_SECONDS = 60 * 60
const tokenKey = (tokenHash: string) => `tracking-token:${tokenHash}`
/** When each token last sent locations; written to Postgres by the maintenance job. */
const LAST_USED_KEY = 'tracking-token:last-used'

async function forgetTokenHashes(tokenHashes: string[]) {
  if (!tokenHashes.length) return
  await tryRedis((client) => client.del(...tokenHashes.map(tokenKey)))
}

async function liveTokenHashes(where: { tripId?: string; clerkUserId: string }) {
  const tokens = await prisma.trackingToken.findMany({ where: { ...where, revokedAt: null }, select: { tokenHash: true } })
  return tokens.map((token) => token.tokenHash)
}

/** Issues a new tracking token for the coordinator on this trip and revokes their earlier ones. */
export async function issueTrackingToken(tripId: string, clerkUserId: string) {
  const token = randomBytes(32).toString('base64url')
  const now = new Date()
  const earlier = await liveTokenHashes({ tripId, clerkUserId })
  await prisma.$transaction([
    prisma.trackingToken.updateMany({
      where: { tripId, clerkUserId, revokedAt: null },
      data: { revokedAt: now },
    }),
    prisma.trackingToken.create({ data: { tripId, clerkUserId, tokenHash: hashToken(token) } }),
  ])
  await forgetTokenHashes(earlier)
  return token
}

function bearerToken(request: Request) {
  const match = request.headers.get('authorization')?.match(/^Bearer (\S+)$/)
  return match?.[1] ?? null
}

/** The live tracking token sent as `Authorization: Bearer <token>`, with its trip. */
export async function requireTrackingToken(request: Request): Promise<LiveTrackingToken & { tokenHash: string }> {
  const token = bearerToken(request)
  if (!token) throw revokedError()
  const tokenHash = hashToken(token)

  const cached = await tryRedis((client) => client.get<CachedToken>(tokenKey(tokenHash)))
  if (cached) {
    return {
      ...cached,
      tokenHash,
      trip: { ...cached.trip, startDate: new Date(cached.trip.startDate), endDate: new Date(cached.trip.endDate) },
    }
  }

  const record = await prisma.trackingToken.findUnique({
    where: { tokenHash },
    include: { trip: { select: { id: true, status: true, startDate: true, endDate: true } } },
  })
  if (!record || record.revokedAt) throw revokedError()

  const live: LiveTrackingToken = { id: record.id, tripId: record.tripId, clerkUserId: record.clerkUserId, trip: record.trip }
  const toCache: CachedToken = {
    ...live,
    trip: { ...record.trip, startDate: record.trip.startDate.getTime(), endDate: record.trip.endDate.getTime() },
  }
  await tryRedis((client) => client.set(tokenKey(tokenHash), toCache, { ex: TOKEN_TTL_SECONDS }))
  return { ...live, tokenHash }
}

function revokedError() {
  return new ApiError('UNAUTHENTICATED', 'La transmisión de ubicación se detuvo. Ábrela de nuevo desde la app.')
}

/** Revokes the token the request was made with (the app paused tracking or signed out). */
export async function revokeTrackingToken(token: { id: string; tokenHash: string }) {
  await prisma.trackingToken.update({ where: { id: token.id }, data: { revokedAt: new Date() } })
  await forgetTokenHashes([token.tokenHash])
}

/** Revokes every live token of this coordinator on this trip (tracking paused from the app). */
export async function revokeTrackingTokens(tripId: string, clerkUserId: string) {
  const hashes = await liveTokenHashes({ tripId, clerkUserId })
  await prisma.trackingToken.updateMany({
    where: { tripId, clerkUserId, revokedAt: null },
    data: { revokedAt: new Date() },
  })
  await forgetTokenHashes(hashes)
}

/** Forgets every cached token of a person, before their tokens are deleted with their account. */
export async function forgetTrackingTokensOf(clerkUserId: string) {
  await forgetTokenHashes(await liveTokenHashes({ clerkUserId }))
}

/** Forgets every cached token of a trip, after its status changes in a way they must see (reopened). */
export async function forgetTripTrackingTokens(tripId: string) {
  const tokens = await prisma.trackingToken.findMany({ where: { tripId, revokedAt: null }, select: { tokenHash: true } })
  await forgetTokenHashes(tokens.map((token) => token.tokenHash))
}

/** Forgets a cached token so the next request re-reads it, with its trip, from Postgres. */
export async function forgetTrackingToken(tokenHash: string) {
  await forgetTokenHashes([tokenHash])
}

/** Notes when a token last sent locations: in Redis, or straight in Postgres without it. */
export async function noteTrackingTokenUse(tokenId: string, at: Date) {
  const noted = await tryRedis((client) => client.hset(LAST_USED_KEY, { [tokenId]: at.getTime() }))
  if (noted !== undefined) return
  await prisma.trackingToken.update({ where: { id: tokenId }, data: { lastUsedAt: at } })
}

/** Writes the use times noted in Redis to Postgres (run by the maintenance job). */
export async function archiveTrackingTokenUse(): Promise<number> {
  if (!redis) return 0
  const noted = await redis.hgetall<Record<string, number>>(LAST_USED_KEY)
  const entries = Object.entries(noted ?? {})
  for (const [tokenId, at] of entries) {
    // updateMany: a token deleted meanwhile (account deletion) is simply skipped.
    await prisma.trackingToken.updateMany({ where: { id: tokenId }, data: { lastUsedAt: new Date(Number(at)) } })
  }
  if (entries.length) await redis.hdel(LAST_USED_KEY, ...entries.map(([tokenId]) => tokenId))
  return entries.length
}
