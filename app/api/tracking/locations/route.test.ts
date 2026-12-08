import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@prisma/client'
import { mockDeep, mockReset, type DeepMockProxy } from 'vitest-mock-extended'
import { FakeRedis } from '@/lib/test/fake-redis'

const holder = vi.hoisted(() => ({ client: null as FakeRedis | null }))
vi.mock('@/lib/db', () => ({ prisma: mockDeep<PrismaClient>() }))
vi.mock('@/lib/redis', async () => (await import('@/lib/test/fake-redis')).redisModuleFor(holder))
vi.mock('@/lib/error-reporting', () => ({ reportErrorInBackground: vi.fn() }))

const { prisma } = await import('@/lib/db')
const { POST } = await import('./route')
const { issueTrackingToken } = await import('@/lib/api/tracking-token')
const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>

// 10:00 in Chile on 9 December 2026; the trip runs 8–12 December.
const now = new Date('2026-12-09T13:00:00Z')
const trip = {
  id: 'trip-1',
  status: 'IN_TRANSIT',
  startDate: new Date('2026-12-08T03:00:00Z'),
  endDate: new Date('2026-12-12T03:00:00Z'),
}

function send(token: string, recordedAt: number[]) {
  const request = new Request('https://app.example.com/api/tracking/locations', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ points: recordedAt.map((ms) => ({ lat: -33.4, lng: -70.6, accuracy: 20, recordedAt: ms })) }),
  })
  return POST(request, { params: Promise.resolve({}) })
}

function tokenRow(status = trip.status) {
  return { id: 'token-1', tripId: 'trip-1', clerkUserId: 'user-1', revokedAt: null, trip: { ...trip, status } }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  mockReset(prismaMock)
  holder.client = new FakeRedis()
  prismaMock.$transaction.mockResolvedValue([] as never)
  prismaMock.trackingToken.findMany.mockResolvedValue([])
  prismaMock.locationPing.findFirst.mockResolvedValue(null)
})

describe('POST /api/tracking/locations with Redis', () => {
  it('reaches Postgres only on the first batch of a trip under way', async () => {
    const token = await issueTrackingToken('trip-1', 'user-1')
    prismaMock.trackingToken.findUnique.mockResolvedValue(tokenRow() as never)

    expect((await send(token, [now.getTime() - 60_000])).status).toBe(201)
    mockReset(prismaMock)

    const second = await send(token, [now.getTime() - 30_000, now.getTime()])
    expect(second.status).toBe(201)
    expect(await second.json()).toEqual({ received: 2, stored: 2 })
    // Token, latest location, archive list and last use: all from Redis.
    expect(prismaMock.trackingToken.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.locationPing.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.locationPing.createMany).not.toHaveBeenCalled()
    expect(prismaMock.trackingToken.update).not.toHaveBeenCalled()
    expect(prismaMock.trip.updateMany).not.toHaveBeenCalled()
  })

  it('ignores a batch sent again (its answer was lost)', async () => {
    const token = await issueTrackingToken('trip-1', 'user-1')
    prismaMock.trackingToken.findUnique.mockResolvedValue(tokenRow() as never)

    await send(token, [now.getTime() - 30_000, now.getTime()])
    const again = await send(token, [now.getTime() - 30_000, now.getTime()])
    expect(await again.json()).toEqual({ received: 2, stored: 0 })
  })

  it('starts a Pendiente trip, then re-reads the token to see it under way', async () => {
    const token = await issueTrackingToken('trip-1', 'user-1')
    prismaMock.trackingToken.findUnique.mockResolvedValue(tokenRow('PENDING') as never)
    prismaMock.trip.updateMany.mockResolvedValue({ count: 1 })

    await send(token, [now.getTime() - 30_000])
    expect(prismaMock.trip.updateMany).toHaveBeenCalledTimes(1)

    prismaMock.trackingToken.findUnique.mockResolvedValue(tokenRow('IN_TRANSIT') as never)
    await send(token, [now.getTime()])
    expect(prismaMock.trackingToken.findUnique).toHaveBeenCalledTimes(2)
    expect(prismaMock.trip.updateMany).toHaveBeenCalledTimes(1)
  })

  it('stops a token as soon as it is replaced', async () => {
    const first = await issueTrackingToken('trip-1', 'user-1')
    prismaMock.trackingToken.findUnique.mockResolvedValue(tokenRow() as never)
    await send(first, [now.getTime()])

    // Asking for a new token revokes the first one, which Redis must forget at once.
    const { createHash } = await import('node:crypto')
    prismaMock.trackingToken.findMany.mockResolvedValue([
      { tokenHash: createHash('sha256').update(first).digest('hex') },
    ] as never)
    await issueTrackingToken('trip-1', 'user-1')
    prismaMock.trackingToken.findUnique.mockResolvedValue({ ...tokenRow(), revokedAt: new Date() } as never)

    expect((await send(first, [now.getTime() + 15_000])).status).toBe(401)
  })
})
