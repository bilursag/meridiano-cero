import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeRedis } from '@/lib/test/fake-redis'

const holder = vi.hoisted(() => ({ client: null as FakeRedis | null }))
vi.mock('@clerk/nextjs/server', () => ({ auth: vi.fn(async () => ({ userId: 'user_1' })) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    adminUser: { findUnique: vi.fn() },
    tripMembership: { findMany: vi.fn() },
  },
}))
vi.mock('@/lib/redis', async () => (await import('@/lib/test/fake-redis')).redisModuleFor(holder))

const { prisma } = await import('@/lib/db')
const { forgetAccess, requireTripAccess } = await import('./require-role')
const findAdmin = vi.mocked(prisma.adminUser.findUnique)
const findMemberships = vi.mocked(prisma.tripMembership.findMany)

beforeEach(() => {
  holder.client = new FakeRedis()
  findAdmin.mockReset().mockResolvedValue(null)
  findMemberships.mockReset()
})

describe('requireTripAccess with Redis', () => {
  it('remembers a granted role, so polling screens skip Postgres', async () => {
    findMemberships.mockResolvedValue([{ role: 'PARENT' }] as never)

    await expect(requireTripAccess('trip_1')).resolves.toEqual({ clerkUserId: 'user_1', role: 'PARENT' })
    await expect(requireTripAccess('trip_1')).resolves.toEqual({ clerkUserId: 'user_1', role: 'PARENT' })
    expect(findMemberships).toHaveBeenCalledTimes(1)
    expect(findAdmin).toHaveBeenCalledTimes(1)
  })

  it('remembers an admin for every trip', async () => {
    findAdmin.mockResolvedValue({ clerkUserId: 'user_1' } as never)

    await requireTripAccess('trip_1')
    await expect(requireTripAccess('trip_2')).resolves.toEqual({ clerkUserId: 'user_1', role: 'ADMIN' })
    expect(findAdmin).toHaveBeenCalledTimes(1)
  })

  it('checks a refusal again every time', async () => {
    findMemberships.mockResolvedValue([])

    await expect(requireTripAccess('trip_1')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    findMemberships.mockResolvedValue([{ role: 'PARENT' }] as never)
    await expect(requireTripAccess('trip_1')).resolves.toMatchObject({ role: 'PARENT' })
  })

  it('sees a removed membership right after forgetAccess', async () => {
    findMemberships.mockResolvedValue([{ role: 'PARENT' }] as never)
    await requireTripAccess('trip_1')

    findMemberships.mockResolvedValue([])
    await forgetAccess('user_1')
    await expect(requireTripAccess('trip_1')).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('reads Postgres as before when Redis fails', async () => {
    holder.client!.failing = true
    findMemberships.mockResolvedValue([{ role: 'MONITOR' }] as never)

    await expect(requireTripAccess('trip_1')).resolves.toMatchObject({ role: 'MONITOR' })
    await expect(requireTripAccess('trip_1')).resolves.toMatchObject({ role: 'MONITOR' })
    expect(findMemberships).toHaveBeenCalledTimes(2)
  })
})
