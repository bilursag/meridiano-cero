import { prisma } from '@/lib/db'
import { redis, tryRedis } from '@/lib/redis'
import type { PlannedPing } from '@/lib/location-batch'

/**
 * Where the trips' locations live. With Redis, a new location goes to Redis (the trip's latest
 * fix, read by every map, plus a list of fixes waiting to be archived) and the scheduled
 * maintenance job copies the waiting ones to Postgres every few hours, so a coordinator sending
 * every minute never keeps Postgres awake. Without Redis, everything reads and writes Postgres.
 *
 * Postgres alone is therefore behind by up to one maintenance run: always read the latest
 * location through latestPings, never from the LocationPing table.
 */

export type LivePing = { tripId: string; lat: number; lng: number; accuracy: number; createdAt: Date }

type StoredPing = { lat: number; lng: number; accuracy: number; at: number }

/** Remembered for a trip that has never sent a location, so the maps don't ask Postgres again. */
const NO_PING = 'none'
const NO_PING_TTL_SECONDS = 6 * 60 * 60
/** A trip's latest location outlives any trip; it is re-read from Postgres if it ever expires. */
const LAST_PING_TTL_SECONDS = 30 * 24 * 60 * 60
/** Fixes archived per trip and run, and per insert: a backlog drains over a few runs. */
const ARCHIVE_BATCH = 5_000
const INSERT_CHUNK = 1_000

const PENDING_TRIPS_KEY = 'trips:pending-pings'
const lastKey = (tripId: string) => `trip:${tripId}:last-ping`
const pendingKey = (tripId: string) => `trip:${tripId}:pending-pings`

// Drops the archived fixes and, in the same step, forgets the trip once nothing is left, so a fix
// added meanwhile is never stranded in a list the job no longer visits.
const TRIM_ARCHIVED_SCRIPT = `
redis.call('LTRIM', KEYS[1], tonumber(ARGV[1]), -1)
if redis.call('LLEN', KEYS[1]) == 0 then redis.call('SREM', KEYS[2], ARGV[2]) end
return 1`

function toStored(ping: PlannedPing): StoredPing {
  return { lat: ping.lat, lng: ping.lng, accuracy: ping.accuracy, at: ping.createdAt.getTime() }
}

function fromStored(tripId: string, stored: StoredPing): LivePing {
  return { tripId, lat: stored.lat, lng: stored.lng, accuracy: stored.accuracy, createdAt: new Date(stored.at) }
}

async function latestFromPostgres(tripIds: string[]): Promise<Map<string, LivePing>> {
  // One indexed lookup per trip ([tripId, createdAt]); `distinct` would read every row.
  const rows = await Promise.all(
    tripIds.map((tripId) =>
      prisma.locationPing.findFirst({
        where: { tripId },
        orderBy: { createdAt: 'desc' },
        select: { tripId: true, lat: true, lng: true, accuracy: true, createdAt: true },
      })
    )
  )
  return new Map(rows.filter((row) => row !== null).map((row) => [row.tripId, row]))
}

/** The newest location of each trip that has one. */
export async function latestPings(tripIds: string[]): Promise<Map<string, LivePing>> {
  const result = new Map<string, LivePing>()
  if (!tripIds.length) return result

  const cached = await tryRedis((client) => client.mget<(StoredPing | typeof NO_PING | null)[]>(...tripIds.map(lastKey)))
  const unknown: string[] = []
  tripIds.forEach((tripId, index) => {
    const value = cached?.[index]
    if (value === undefined || value === null) unknown.push(tripId)
    else if (value !== NO_PING) result.set(tripId, fromStored(tripId, value))
  })
  if (!unknown.length) return result

  const fromPostgres = await latestFromPostgres(unknown)
  for (const [tripId, ping] of fromPostgres) result.set(tripId, ping)

  // Remember what Postgres said; NX keeps a location that arrived in the meantime.
  if (cached) {
    await tryRedis((client) => {
      const pipeline = client.pipeline()
      for (const tripId of unknown) {
        const ping = fromPostgres.get(tripId)
        if (ping) pipeline.set(lastKey(tripId), toStored(ping), { nx: true, ex: LAST_PING_TTL_SECONDS })
        else pipeline.set(lastKey(tripId), NO_PING, { nx: true, ex: NO_PING_TTL_SECONDS })
      }
      return pipeline.exec()
    })
  }
  return result
}

export async function latestPing(tripId: string): Promise<LivePing | null> {
  return (await latestPings([tripId])).get(tripId) ?? null
}

/** Stores accepted locations, oldest first (as planPingBatch returns them). */
export async function recordPings(tripId: string, pings: PlannedPing[]): Promise<void> {
  if (!pings.length) return
  const newest = pings[pings.length - 1]

  const stored = await tryRedis(async (client) => {
    const transaction = client.multi()
    transaction.rpush(pendingKey(tripId), ...pings.map(toStored))
    transaction.sadd(PENDING_TRIPS_KEY, tripId)
    transaction.set(lastKey(tripId), toStored(newest), { ex: LAST_PING_TTL_SECONDS })
    await transaction.exec()
    return true
  })
  if (stored) return

  await prisma.locationPing.createMany({ data: pings.map((ping) => ({ tripId, ...ping })) })
}

/**
 * Copies the locations waiting in Redis to Postgres (run by the maintenance job). Locations of a
 * trip deleted meanwhile are dropped. Answers how many were archived.
 */
export async function archivePendingPings(): Promise<number> {
  if (!redis) return 0
  const tripIds = await redis.smembers(PENDING_TRIPS_KEY)
  if (!tripIds.length) return 0

  const existing = await prisma.trip.findMany({ where: { id: { in: tripIds } }, select: { id: true } })
  const existingIds = new Set(existing.map((trip) => trip.id))

  let archived = 0
  for (const tripId of tripIds) {
    const pending = await redis.lrange<StoredPing>(pendingKey(tripId), 0, ARCHIVE_BATCH - 1)
    if (existingIds.has(tripId)) {
      for (let start = 0; start < pending.length; start += INSERT_CHUNK) {
        const chunk = pending.slice(start, start + INSERT_CHUNK)
        await prisma.locationPing.createMany({
          data: chunk.map((ping) => ({ tripId, lat: ping.lat, lng: ping.lng, accuracy: ping.accuracy, createdAt: new Date(ping.at) })),
        })
      }
      archived += pending.length
    }
    await redis.eval(TRIM_ARCHIVED_SCRIPT, [pendingKey(tripId), PENDING_TRIPS_KEY], [String(pending.length), tripId])
  }
  return archived
}
