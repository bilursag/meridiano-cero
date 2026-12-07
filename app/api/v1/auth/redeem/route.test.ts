import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@clerk/nextjs/server', () => ({ auth: vi.fn(async () => ({ userId: 'user_1' })) }))
vi.mock('@/lib/notifications', () => ({ notifyInBackground: vi.fn(), notifyMonitorJoined: vi.fn() }))
vi.mock('@/lib/error-reporting', () => ({ reportErrorInBackground: vi.fn() }))

// The transaction mock runs the callback against the same delegates.
const db = {
  redeemAttempt: { count: vi.fn(), create: vi.fn() },
  accessCode: { findUnique: vi.fn(), updateMany: vi.fn() },
  tripMembership: { findUnique: vi.fn(), createMany: vi.fn() },
}
vi.mock('@/lib/db', () => ({
  prisma: { ...db, $transaction: vi.fn(async (callback: (client: typeof db) => Promise<unknown>) => callback(db)) },
}))

const { notifyInBackground } = await import('@/lib/notifications')
const { POST } = await import('./route')

const context = { params: Promise.resolve({}) }
const monitorCode = { id: 'code_m', code: 'TSTM01', role: 'MONITOR', tripId: 'trip_1', usedAt: null }
const parentCode = { id: 'code_p', code: 'TSTP01', role: 'PARENT', tripId: 'trip_1', usedAt: null }

function redeem(code: string) {
  const request = new Request('https://app.example.com/api/v1/auth/redeem', {
    method: 'POST',
    body: JSON.stringify({ code }),
  })
  return POST(request, context)
}

beforeEach(() => {
  vi.clearAllMocks()
  db.redeemAttempt.count.mockResolvedValue(0)
  db.redeemAttempt.create.mockResolvedValue({})
  db.tripMembership.findUnique.mockResolvedValue(null)
  db.tripMembership.createMany.mockResolvedValue({ count: 1 })
  db.accessCode.updateMany.mockResolvedValue({ count: 1 })
})

describe('POST /api/v1/auth/redeem', () => {
  it('takes an unused coordinator code for the first account that redeems it', async () => {
    db.accessCode.findUnique.mockResolvedValue(monitorCode)

    const response = await redeem('TST M01')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ role: 'MONITOR', tripId: 'trip_1' })
    expect(db.accessCode.updateMany).toHaveBeenCalledWith({
      where: { id: 'code_m', usedAt: null },
      data: { usedAt: expect.any(Date), usedByClerkUserId: 'user_1' },
    })
    expect(db.tripMembership.createMany).toHaveBeenCalledWith({
      data: { clerkUserId: 'user_1', tripId: 'trip_1', role: 'MONITOR' },
      skipDuplicates: true,
    })
    expect(notifyInBackground).toHaveBeenCalledOnce()
  })

  it('turns away anyone else once the coordinator code is used', async () => {
    db.accessCode.findUnique.mockResolvedValue({ ...monitorCode, usedAt: new Date() })
    db.accessCode.updateMany.mockResolvedValue({ count: 0 })

    const response = await redeem('TSTM01')

    expect(response.status).toBe(409)
    expect((await response.json()).error.message).toMatch(/ya fue usado/)
    expect(db.tripMembership.createMany).not.toHaveBeenCalled()
    expect(notifyInBackground).not.toHaveBeenCalled()
  })

  it("lets a coordinator already on the trip enter a code again without using it up", async () => {
    db.accessCode.findUnique.mockResolvedValue({ ...monitorCode, usedAt: new Date() })
    db.tripMembership.findUnique.mockResolvedValue({ id: 'm_1' })

    const response = await redeem('TSTM01')

    expect(response.status).toBe(200)
    expect(db.accessCode.updateMany).not.toHaveBeenCalled()
    expect(db.tripMembership.createMany).not.toHaveBeenCalled()
    expect(notifyInBackground).not.toHaveBeenCalled()
  })

  it('keeps parent and student codes shared by the whole group', async () => {
    db.accessCode.findUnique.mockResolvedValue(parentCode)

    const response = await redeem('TSTP01')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ role: 'PARENT', tripId: 'trip_1' })
    expect(db.accessCode.updateMany).not.toHaveBeenCalled()
    expect(db.tripMembership.createMany).toHaveBeenCalledWith({
      data: { clerkUserId: 'user_1', tripId: 'trip_1', role: 'PARENT' },
      skipDuplicates: true,
    })
  })
})
