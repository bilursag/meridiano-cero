import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@prisma/client'
import { mockDeep, mockReset, type DeepMockProxy } from 'vitest-mock-extended'
import { FakeRedis } from '@/lib/test/fake-redis'

const holder = vi.hoisted(() => ({ client: null as FakeRedis | null }))
vi.mock('@/lib/db', () => ({ prisma: mockDeep<PrismaClient>() }))
vi.mock('@/lib/redis', async () => (await import('@/lib/test/fake-redis')).redisModuleFor(holder))

const { prisma } = await import('@/lib/db')
const { archivePendingPings, latestPing, latestPings, recordPings } = await import('./live-location')
const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>

const at = (iso: string) => new Date(iso)
const ping = (iso: string, lat = -33.4) => ({ lat, lng: -70.6, accuracy: 20, createdAt: at(iso) })

beforeEach(() => {
  mockReset(prismaMock)
  holder.client = null
})

describe('without Redis', () => {
  it('stores and reads locations in Postgres, as before', async () => {
    await recordPings('trip-1', [ping('2026-12-07T15:00:00Z')])
    expect(prismaMock.locationPing.createMany).toHaveBeenCalledWith({
      data: [{ tripId: 'trip-1', ...ping('2026-12-07T15:00:00Z') }],
    })

    prismaMock.locationPing.findFirst.mockResolvedValue({ tripId: 'trip-1', ...ping('2026-12-07T15:00:00Z') } as never)
    expect(await latestPing('trip-1')).toEqual({ tripId: 'trip-1', ...ping('2026-12-07T15:00:00Z') })
  })
})

describe('with Redis', () => {
  beforeEach(() => {
    holder.client = new FakeRedis()
  })

  it('keeps a new location in Redis only, and the maps read it from there', async () => {
    await recordPings('trip-1', [ping('2026-12-07T15:00:00Z'), ping('2026-12-07T15:00:15Z', -33.5)])

    expect(await latestPing('trip-1')).toEqual({ tripId: 'trip-1', ...ping('2026-12-07T15:00:15Z', -33.5) })
    expect(prismaMock.locationPing.createMany).not.toHaveBeenCalled()
    expect(prismaMock.locationPing.findFirst).not.toHaveBeenCalled()
  })

  it('asks Postgres once for a trip Redis does not know, then remembers the answer', async () => {
    prismaMock.locationPing.findFirst.mockImplementation((async ({ where }: { where: { tripId: string } }) =>
      where.tripId === 'trip-1' ? { tripId: 'trip-1', ...ping('2026-12-01T12:00:00Z') } : null) as never)

    const first = await latestPings(['trip-1', 'trip-2'])
    expect(first.get('trip-1')).toEqual({ tripId: 'trip-1', ...ping('2026-12-01T12:00:00Z') })
    expect(first.has('trip-2')).toBe(false)
    expect(prismaMock.locationPing.findFirst).toHaveBeenCalledTimes(2)

    // Both answers are remembered, the "no location yet" too.
    const second = await latestPings(['trip-1', 'trip-2'])
    expect(second.get('trip-1')).toEqual(first.get('trip-1'))
    expect(second.has('trip-2')).toBe(false)
    expect(prismaMock.locationPing.findFirst).toHaveBeenCalledTimes(2)
  })

  it('never lets an older Postgres answer replace a location that arrived meanwhile', async () => {
    await recordPings('trip-1', [ping('2026-12-07T15:00:00Z')])
    holder.client!.strings.delete('trip:trip-1:last-ping')
    prismaMock.locationPing.findFirst.mockImplementation((async () => {
      // A new location lands while Postgres is being asked.
      await recordPings('trip-1', [ping('2026-12-07T15:01:00Z', -33.9)])
      return { tripId: 'trip-1', ...ping('2026-12-01T12:00:00Z') }
    }) as never)

    await latestPings(['trip-1'])
    expect(await latestPing('trip-1')).toEqual({ tripId: 'trip-1', ...ping('2026-12-07T15:01:00Z', -33.9) })
  })

  it('archives the waiting locations to Postgres and forgets them', async () => {
    prismaMock.trip.findMany.mockResolvedValue([{ id: 'trip-1' }] as never)
    await recordPings('trip-1', [ping('2026-12-07T15:00:00Z'), ping('2026-12-07T15:00:15Z')])

    expect(await archivePendingPings()).toBe(2)
    expect(prismaMock.locationPing.createMany).toHaveBeenCalledWith({
      data: [
        { tripId: 'trip-1', ...ping('2026-12-07T15:00:00Z') },
        { tripId: 'trip-1', ...ping('2026-12-07T15:00:15Z') },
      ],
    })
    expect(holder.client!.lists.size).toBe(0)
    expect(holder.client!.sets.get('trips:pending-pings')?.size ?? 0).toBe(0)

    // Nothing left: the next run doesn't touch Postgres.
    prismaMock.trip.findMany.mockClear()
    expect(await archivePendingPings()).toBe(0)
    expect(prismaMock.trip.findMany).not.toHaveBeenCalled()
    // The latest location stays for the maps.
    expect(await latestPing('trip-1')).toEqual({ tripId: 'trip-1', ...ping('2026-12-07T15:00:15Z') })
  })

  it('drops the waiting locations of a trip deleted meanwhile', async () => {
    prismaMock.trip.findMany.mockResolvedValue([])
    await recordPings('trip-gone', [ping('2026-12-07T15:00:00Z')])

    expect(await archivePendingPings()).toBe(0)
    expect(prismaMock.locationPing.createMany).not.toHaveBeenCalled()
    expect(holder.client!.lists.size).toBe(0)
  })

  it('falls back to Postgres when Redis fails', async () => {
    holder.client!.failing = true
    await recordPings('trip-1', [ping('2026-12-07T15:00:00Z')])
    expect(prismaMock.locationPing.createMany).toHaveBeenCalledTimes(1)

    prismaMock.locationPing.findFirst.mockResolvedValue({ tripId: 'trip-1', ...ping('2026-12-07T15:00:00Z') } as never)
    expect(await latestPing('trip-1')).toEqual({ tripId: 'trip-1', ...ping('2026-12-07T15:00:00Z') })
  })
})
