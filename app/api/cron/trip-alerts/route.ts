import { NextResponse } from 'next/server'
import { withApiHandler } from '@/lib/api/handler'
import { requireCronSecret } from '@/lib/api/cron-auth'
import { runTripAlerts } from '@/lib/api/trip-alerts'

// Called by Vercel Cron every 10 minutes (vercel.json). With Redis it usually doesn't touch Postgres
// (see lib/api/trip-alerts.ts); closing ended trips is the maintenance job's.
export const GET = withApiHandler(async (request) => {
  requireCronSecret(request)

  const { checked, alerts } = await runTripAlerts()
  return NextResponse.json({
    checked,
    created: alerts.length,
    alerts: alerts.map(({ type, tripId }) => ({ type, tripId })),
  })
})
