import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@prisma/client'
import { mockDeep, mockReset, type DeepMockProxy } from 'vitest-mock-extended'
import { FakeRedis } from '@/lib/test/fake-redis'

const holder = vi.hoisted(() => ({ client: null as FakeRedis | null }))
vi.mock('@/lib/db', () => ({ prisma: mockDeep<PrismaClient>() }))
vi.mock('@/lib/redis', async () => (await import('@/lib/test/fake-redis')).redisModuleFor(holder))
vi.mock('@/lib/push-triggers', () => ({ pushNoSignal: vi.fn(async () => {}) }))

const { prisma } = await import('@/lib/db')
const { runTripAlerts, forgetAlertCandidates } = await import('./trip-alerts')
const { recordPings } = await import('@/lib/live-location')
const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>

// 10:00 in Chile on 9 December 2026; the trip runs 8–12 December.
const now = new Date('2026-12-09T13:00:00Z')
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000)

function tripRow(status = 'IN_TRANSIT', notifications: { type: string; createdAt: Date }[] = []) {
  return {
    id: 'trip-1',
    name: 'Bariloche',
    status,
    startDate: new Date('2026-12-08T03:00:00Z'),
    endDate: new Date('2026-12-12T03:00:00Z'),
    memberships: [{ id: 'm-1' }],
    notifications,
  }
}

beforeEach(() => {
  mockReset(prismaMock)
  holder.client = new FakeRedis()
  prismaMock.notification.createMany.mockResolvedValue({ count: 1 })
})

describe('runTripAlerts with Redis', () => {
  it('leaves Postgres asleep while every trip is sending its location', async () => {
    prismaMock.trip.findMany.mockResolvedValue([tripRow()] as never)
    await recordPings('trip-1', [{ lat: -41, lng: -71, accuracy: 20, createdAt: minutesAgo(2) }])
    await runTripAlerts(now)
    mockReset(prismaMock)

    expect(await runTripAlerts(now)).toEqual({ checked: 1, alerts: [] })
    expect(prismaMock.trip.findMany).not.toHaveBeenCalled()
    expect(prismaMock.locationPing.findFirst).not.toHaveBeenCalled()
  })

  it('confirms a due alert against Postgres, alerts once, and stays quiet after', async () => {
    prismaMock.trip.findMany.mockResolvedValue([tripRow()] as never)
    await recordPings('trip-1', [{ lat: -41, lng: -71, accuracy: 20, createdAt: minutesAgo(45) }])

    const { alerts } = await runTripAlerts(now)
    expect(alerts.map((alert) => alert.type)).toEqual(['TRIP_NO_SIGNAL'])
    expect(prismaMock.notification.createMany).toHaveBeenCalledTimes(1)

    // The alert is now part of what is remembered: the next run doesn't wake Postgres.
    prismaMock.trip.findMany.mockReset().mockResolvedValue([
      tripRow('IN_TRANSIT', [{ type: 'TRIP_NO_SIGNAL', createdAt: now }]),
    ] as never)
    await forgetAlertCandidates()
    await runTripAlerts(now)
    prismaMock.trip.findMany.mockClear()
    expect((await runTripAlerts(new Date(now.getTime() + 10 * 60_000))).alerts).toEqual([])
    expect(prismaMock.trip.findMany).not.toHaveBeenCalled()
  })

  it('raises no alert from stale candidates: the group stopped to rest meanwhile', async () => {
    prismaMock.trip.findMany.mockResolvedValue([tripRow('IN_TRANSIT')] as never)
    await recordPings('trip-1', [{ lat: -41, lng: -71, accuracy: 20, createdAt: minutesAgo(5) }])
    await runTripAlerts(now)

    // 40 minutes later the remembered trip still says "En ruta", but Postgres says it is resting.
    prismaMock.trip.findMany.mockResolvedValue([tripRow('RESTING')] as never)
    const later = new Date(now.getTime() + 40 * 60_000)
    expect((await runTripAlerts(later)).alerts).toEqual([])
    expect(prismaMock.notification.createMany).not.toHaveBeenCalled()
  })
})
