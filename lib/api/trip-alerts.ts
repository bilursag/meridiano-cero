import { addDays } from 'date-fns'
import { prisma } from '@/lib/db'
import { tryRedis } from '@/lib/redis'
import { latestPings, type LivePing } from '@/lib/live-location'
import { NO_MONITOR_DAYS_BEFORE, planTripAlerts, type TripAlertInput } from '@/lib/trip-alerts'
import { pushNoSignal } from '@/lib/push-triggers'

/**
 * The alerts job runs every 10 minutes. So that it doesn't wake Postgres every time, the trips it
 * checks (the candidates) are remembered in Redis, and the latest locations come from Redis too:
 * a run touches Postgres only when an alert looks due (it then reloads the candidates, so an alert
 * is never raised from stale data) or when the remembered candidates are gone. Every write that
 * changes a trip's status or dates calls forgetAlertCandidates; the maintenance job reloads them
 * every few hours to pick up the rest (a trip entering the window, a coordinator assigned).
 */

type Candidate = Omit<TripAlertInput, 'lastPingAt'>
type CachedCandidate = Omit<Candidate, 'startDate' | 'endDate' | 'lastNoSignalAlertAt'> & {
  startDate: number
  endDate: number
  lastNoSignalAlertAt: number | null
}

const CANDIDATES_KEY = 'trip-alerts:candidates'
/** Longer than the maintenance job's interval, which reloads them. */
const CANDIDATES_TTL_SECONDS = 4 * 60 * 60

/** Forgets the remembered candidates, after a write that changes a trip's status, dates or existence. */
export async function forgetAlertCandidates() {
  await tryRedis((client) => client.del(CANDIDATES_KEY))
}

async function loadCandidates(now: Date): Promise<Candidate[]> {
  const trips = await prisma.trip.findMany({
    where: {
      status: { not: 'FINISHED' },
      // In the field now, or leaving within the "no coordinator" window (a day of slack each side).
      endDate: { gte: addDays(now, -1) },
      startDate: { lte: addDays(now, NO_MONITOR_DAYS_BEFORE + 1) },
    },
    select: {
      id: true,
      name: true,
      status: true,
      startDate: true,
      endDate: true,
      memberships: { where: { role: 'MONITOR' }, take: 1, select: { id: true } },
      notifications: {
        where: { type: { in: ['TRIP_NO_SIGNAL', 'TRIP_NO_MONITOR'] } },
        orderBy: { createdAt: 'desc' },
        select: { type: true, createdAt: true },
      },
    },
  })

  return trips.map((trip) => ({
    id: trip.id,
    name: trip.name,
    status: trip.status,
    startDate: trip.startDate,
    endDate: trip.endDate,
    hasMonitor: trip.memberships.length > 0,
    lastNoSignalAlertAt: trip.notifications.find((n) => n.type === 'TRIP_NO_SIGNAL')?.createdAt ?? null,
    hasNoMonitorAlert: trip.notifications.some((n) => n.type === 'TRIP_NO_MONITOR'),
  }))
}

/** Loads the candidates from Postgres and remembers them. */
export async function reloadAlertCandidates(now: Date = new Date()): Promise<Candidate[]> {
  const candidates = await loadCandidates(now)
  const toCache: CachedCandidate[] = candidates.map((trip) => ({
    ...trip,
    startDate: trip.startDate.getTime(),
    endDate: trip.endDate.getTime(),
    lastNoSignalAlertAt: trip.lastNoSignalAlertAt?.getTime() ?? null,
  }))
  await tryRedis((client) => client.set(CANDIDATES_KEY, toCache, { ex: CANDIDATES_TTL_SECONDS }))
  return candidates
}

async function rememberedCandidates(): Promise<Candidate[] | null> {
  const cached = await tryRedis((client) => client.get<CachedCandidate[]>(CANDIDATES_KEY))
  if (!cached) return null
  return cached.map((trip) => ({
    ...trip,
    startDate: new Date(trip.startDate),
    endDate: new Date(trip.endDate),
    lastNoSignalAlertAt: trip.lastNoSignalAlertAt === null ? null : new Date(trip.lastNoSignalAlertAt),
  }))
}

function withPings(candidates: Candidate[], pings: Map<string, LivePing>): TripAlertInput[] {
  return candidates.map((trip) => ({ ...trip, lastPingAt: pings.get(trip.id)?.createdAt ?? null }))
}

/** Checks the trips that could need an alert now, creates the due notifications and returns them. */
export async function runTripAlerts(now: Date = new Date()) {
  const remembered = await rememberedCandidates()
  let candidates = remembered ?? (await reloadAlertCandidates(now))
  if (!candidates.length) return { checked: 0, alerts: [] }

  const pings = await latestPings(candidates.map((trip) => trip.id))
  let alerts = planTripAlerts(withPings(candidates, pings), now)
  // Remembered candidates can be a few hours old: confirm against Postgres before alerting anyone.
  if (alerts.length && remembered) {
    candidates = await reloadAlertCandidates(now)
    alerts = planTripAlerts(withPings(candidates, pings), now)
  }
  if (!alerts.length) return { checked: candidates.length, alerts }

  await prisma.notification.createMany({ data: alerts })
  // The new alerts are part of what the next runs must know (one alert per outage).
  await reloadAlertCandidates(now)

  // The panel's feed is the record; the push to the coordinators is best effort.
  for (const alert of alerts) {
    if (alert.type !== 'TRIP_NO_SIGNAL') continue
    await pushNoSignal(alert.tripId).catch((error) => console.error('[push] no-signal', error))
  }
  return { checked: candidates.length, alerts }
}
