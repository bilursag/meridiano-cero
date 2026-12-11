import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const access = vi.hoisted(() => ({ role: 'MONITOR' as 'MONITOR' | 'ADMIN' | 'PARENT' }))
vi.mock('@/lib/api/require-role', () => ({
  requireTripAccess: vi.fn(async () => ({ clerkUserId: 'user_1', role: access.role })),
  requireAdmin: vi.fn(),
}))
vi.mock('@/lib/notifications', () => ({ notifyInBackground: vi.fn(), notifyTripStatusChanged: vi.fn() }))
vi.mock('@/lib/error-reporting', () => ({ reportErrorInBackground: vi.fn() }))
vi.mock('@/lib/api/trip-alerts', () => ({ forgetAlertCandidates: vi.fn() }))
vi.mock('@/lib/api/tracking-token', () => ({ forgetTripTrackingTokens: vi.fn() }))
vi.mock('@vercel/blob', () => ({ del: vi.fn() }))

const db = {
  trip: { findUnique: vi.fn(), update: vi.fn() },
  itineraryItem: { aggregate: vi.fn() },
  program: { findUnique: vi.fn() },
}
vi.mock('@/lib/db', () => ({ prisma: db }))

const { forgetTripTrackingTokens } = await import('@/lib/api/tracking-token')
const { PATCH } = await import('./route')

// Leaves 15 Dec 2026 and comes back 20 Dec (Chile midnights).
const trip = { status: 'PENDING', startDate: new Date('2026-12-15T03:00:00Z'), endDate: new Date('2026-12-20T03:00:00Z') }

function patch(body: unknown) {
  const request = new Request('https://app.example.com/api/v1/trips/trip_1', { method: 'PATCH', body: JSON.stringify(body) })
  return PATCH(request, { params: Promise.resolve({ tripId: 'trip_1' }) })
}

function at(iso: string) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(iso))
}

beforeEach(() => {
  vi.clearAllMocks()
  access.role = 'MONITOR'
  db.trip.update.mockImplementation(async ({ data }) => ({ id: 'trip_1', name: 'Grupo', ...trip, ...data }))
})
afterEach(() => vi.useRealTimers())

describe('PATCH /api/v1/trips/[tripId] status', () => {
  it("won't let a coordinator finish a trip before it leaves", async () => {
    at('2026-12-04T18:56:00Z')
    db.trip.findUnique.mockResolvedValue(trip)

    const response = await patch({ status: 'FINISHED' })

    expect(response.status).toBe(422)
    expect((await response.json()).error.message).toMatch(/sale el 15 de diciembre/)
    expect(db.trip.update).not.toHaveBeenCalled()
  })

  it('lets a coordinator finish the trip once it has started', async () => {
    at('2026-12-19T22:00:00Z')
    db.trip.findUnique.mockResolvedValue({ ...trip, status: 'IN_ACTIVITY' })

    const response = await patch({ status: 'FINISHED' })

    expect(response.status).toBe(200)
    expect(db.trip.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'FINISHED' } }))
  })

  it('lets an admin finish a trip before it leaves (a cancelled group)', async () => {
    at('2026-12-04T18:56:00Z')
    access.role = 'ADMIN'
    db.trip.findUnique.mockResolvedValue(trip)

    expect((await patch({ status: 'FINISHED' })).status).toBe(200)
  })

  it("won't let a coordinator reopen a finished trip", async () => {
    at('2026-12-10T12:00:00Z')
    db.trip.findUnique.mockResolvedValue({ ...trip, status: 'FINISHED' })

    const response = await patch({ status: 'IN_ACTIVITY' })

    expect(response.status).toBe(403)
    expect((await response.json()).error.message).toMatch(/central/)
    expect(db.trip.update).not.toHaveBeenCalled()
  })

  it('lets an admin reopen a finished trip within its dates and forgets its tracking tokens', async () => {
    at('2026-12-10T12:00:00Z')
    access.role = 'ADMIN'
    db.trip.findUnique.mockResolvedValue({ ...trip, status: 'FINISHED' })

    const response = await patch({ status: 'PENDING' })

    expect(response.status).toBe(200)
    expect((await response.json()).trip.status).toBe('PENDING')
    expect(forgetTripTrackingTokens).toHaveBeenCalledWith('trip_1')
  })

  it("won't reopen a trip whose dates are over, since the scheduled job would finish it again", async () => {
    at('2026-12-22T12:00:00Z')
    access.role = 'ADMIN'
    db.trip.findUnique.mockResolvedValue({ ...trip, status: 'FINISHED' })

    const response = await patch({ status: 'PENDING' })

    expect(response.status).toBe(422)
    expect((await response.json()).error.message).toMatch(/fecha de término/)
    expect(db.trip.update).not.toHaveBeenCalled()
  })

  it('reopens a past trip when the same change moves its end date forward', async () => {
    at('2026-12-22T12:00:00Z')
    access.role = 'ADMIN'
    db.trip.findUnique.mockResolvedValue({ ...trip, status: 'FINISHED' })
    db.itineraryItem.aggregate.mockResolvedValue({ _max: { dayNumber: 6 } })

    const response = await patch({ status: 'PENDING', endDate: '2026-12-27T03:00:00.000Z' })

    expect(response.status).toBe(200)
  })
})
