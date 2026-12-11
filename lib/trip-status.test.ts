import { describe, expect, it } from 'vitest'
import { tripHasStarted, tripIsWithinOpenWindow, tripStatusAfterActivity } from './trip-status'

describe('tripStatusAfterActivity', () => {
  it('puts the group on the road with "En ruta" and at the activity with "En actividad"', () => {
    expect(tripStatusAfterActivity('IN_TRANSIT', 'IN_ACTIVITY')).toBe('IN_TRANSIT')
    expect(tripStatusAfterActivity('PENDING', 'IN_ACTIVITY')).toBe('IN_TRANSIT')
    expect(tripStatusAfterActivity('PENDING', 'RESTING')).toBe('IN_TRANSIT')
    expect(tripStatusAfterActivity('IN_PROGRESS', 'IN_TRANSIT')).toBe('IN_ACTIVITY')
    expect(tripStatusAfterActivity('IN_PROGRESS', 'RESTING')).toBe('IN_ACTIVITY')
  })

  it('leaves the group as it was with "Terminada"', () => {
    expect(tripStatusAfterActivity('COMPLETED', 'IN_ACTIVITY')).toBeNull()
    expect(tripStatusAfterActivity('COMPLETED', 'IN_TRANSIT')).toBeNull()
  })

  it('starts a Pendiente trip with its first "En ruta" or "En actividad"', () => {
    expect(tripStatusAfterActivity('IN_TRANSIT', 'PENDING')).toBe('IN_TRANSIT')
    expect(tripStatusAfterActivity('IN_PROGRESS', 'PENDING')).toBe('IN_ACTIVITY')
    expect(tripStatusAfterActivity('COMPLETED', 'PENDING')).toBeNull()
  })

  it('skips writes when nothing changes and never reopens a finished trip', () => {
    expect(tripStatusAfterActivity('PENDING', 'IN_TRANSIT')).toBeNull()
    expect(tripStatusAfterActivity('IN_PROGRESS', 'IN_ACTIVITY')).toBeNull()
    expect(tripStatusAfterActivity('IN_TRANSIT', 'IN_TRANSIT')).toBeNull()
    expect(tripStatusAfterActivity('PENDING', 'FINISHED')).toBeNull()
    expect(tripStatusAfterActivity('IN_PROGRESS', 'FINISHED')).toBeNull()
  })
})

describe('tripHasStarted', () => {
  // Trip dates are Chile midnight: 15 Dec 2026 00:00 in Chile (UTC-3 in summer).
  const trip = { startDate: new Date('2026-12-15T03:00:00Z') }

  it('is false before the first day begins in Chile', () => {
    expect(tripHasStarted(trip, new Date('2026-12-04T18:56:00Z'))).toBe(false)
    expect(tripHasStarted(trip, new Date('2026-12-15T02:59:59Z'))).toBe(false)
  })

  it('is true from the first day on', () => {
    expect(tripHasStarted(trip, new Date('2026-12-15T03:00:00Z'))).toBe(true)
    expect(tripHasStarted(trip, new Date('2026-12-18T12:00:00Z'))).toBe(true)
  })
})

describe('tripIsWithinOpenWindow', () => {
  const trip = { endDate: new Date('2026-12-20T03:00:00Z') }

  it('is true until noon in Chile the day after the last one', () => {
    expect(tripIsWithinOpenWindow(trip, new Date('2026-12-10T12:00:00Z'))).toBe(true)
    expect(tripIsWithinOpenWindow(trip, new Date('2026-12-21T15:00:00Z'))).toBe(true)
  })

  it('is false once the scheduled job would finish the trip', () => {
    expect(tripIsWithinOpenWindow(trip, new Date('2026-12-21T15:00:01Z'))).toBe(false)
  })
})
