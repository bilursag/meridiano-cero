import { NextResponse } from 'next/server'
import { ApiError } from '@/lib/api/errors'
import { withApiHandler } from '@/lib/api/handler'
import { forgetTrackingToken, noteTrackingTokenUse, requireTrackingToken } from '@/lib/api/tracking-token'
import { pingBatchSchema, planPingBatch, tripAcceptsTracking } from '@/lib/location-batch'
import { latestPing, recordPings } from '@/lib/live-location'
import { locationCouldStartTrip, startPendingTripOnLocation } from '@/lib/api/trip-lifecycle'

/**
 * Locations from the coordinator's background tracking, authenticated with the trip's tracking
 * token (outside /api/v1, whose proxy demands a Clerk session). The phone queues points while
 * offline and sends them oldest first. 401 and 410 tell it to stop tracking.
 *
 * With Redis, a batch of a trip under way touches only Redis (token, latest location, archive
 * list): Postgres stays asleep. See lib/live-location.ts.
 */
export const POST = withApiHandler(async (request) => {
  const token = await requireTrackingToken(request)
  const now = new Date()
  if (!tripAcceptsTracking(token.trip, now)) {
    throw new ApiError('GONE', 'La gira terminó: la transmisión de ubicación se detuvo.')
  }

  const json = await request.json().catch(() => null)
  const parsed = pingBatchSchema.safeParse(json)
  if (!parsed.success) throw new ApiError('VALIDATION_ERROR', 'Las ubicaciones enviadas no son válidas.', parsed.error)

  const tripId = token.trip.id
  const last = await latestPing(tripId)
  const pings = planPingBatch(parsed.data.points, last?.createdAt ?? null, now)

  await recordPings(tripId, pings)
  await noteTrackingTokenUse(token.id, now)

  // Like the single-ping endpoint: the coordinator's location during the trip's dates starts a
  // trip still "Pendiente". The newest stored fix decides, since a queued batch can span midnight.
  // Postgres is asked only when the token's trip says it could start; afterwards the token is
  // re-read, so its trip shows the new status.
  const newest = pings.at(-1)
  if (newest && locationCouldStartTrip(token.trip, newest.createdAt)) {
    await startPendingTripOnLocation(tripId, newest.createdAt)
    await forgetTrackingToken(token.tokenHash)
  }

  return NextResponse.json({ received: parsed.data.points.length, stored: pings.length }, { status: 201 })
})
