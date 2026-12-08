import { NextResponse } from 'next/server'
import { withApiHandler } from '@/lib/api/handler'
import { requireCronSecret } from '@/lib/api/cron-auth'
import { finishEndedTrips } from '@/lib/api/trip-lifecycle'
import { archivePendingPings } from '@/lib/live-location'
import { archiveTrackingTokenUse } from '@/lib/api/tracking-token'
import { reloadAlertCandidates } from '@/lib/api/trip-alerts'

// Called by Vercel Cron every 3 hours (vercel.json): the work that needs Postgres, gathered in one
// run so Postgres wakes a few times a day instead of every 10 minutes. Closes the trips whose dates
// are over (a closed trip already stops taking locations at the end of its window, by date), copies
// the locations and token use waiting in Redis to Postgres, and reloads the alert job's trips.
export const GET = withApiHandler(async (request) => {
  requireCronSecret(request)

  const now = new Date()
  const finished = await finishEndedTrips(now)
  const archivedPings = await archivePendingPings()
  const archivedTokenUse = await archiveTrackingTokenUse()
  const alertCandidates = (await reloadAlertCandidates(now)).length
  return NextResponse.json({ finished, archivedPings, archivedTokenUse, alertCandidates })
})
