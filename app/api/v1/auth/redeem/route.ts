import { NextResponse } from 'next/server'
import { z } from 'zod'
import { auth } from '@clerk/nextjs/server'
import { Role } from '@prisma/client'
import { prisma } from '@/lib/db'
import { ApiError } from '@/lib/api/errors'
import { accessCodeCandidates } from '@/lib/generate-code'
import { withApiHandler } from '@/lib/api/handler'
import { forgetAccess } from '@/lib/api/require-role'
import { notifyInBackground, notifyMonitorJoined } from '@/lib/notifications'

const bodySchema = z.object({ code: z.string().trim().min(1) })

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000
const RATE_LIMIT_MAX_ATTEMPTS = 10

export const POST = withApiHandler(async (request) => {
  const { userId: clerkUserId } = await auth()
  if (!clerkUserId) throw new ApiError('UNAUTHENTICATED', 'Debes iniciar sesión.')

  const windowStart = new Date(Date.now() - RATE_LIMIT_WINDOW_MS)
  const recentAttempts = await prisma.redeemAttempt.count({
    where: { clerkUserId, createdAt: { gte: windowStart } },
  })
  if (recentAttempts >= RATE_LIMIT_MAX_ATTEMPTS) {
    throw new ApiError('RATE_LIMITED', 'Demasiados intentos con códigos. Intenta de nuevo más tarde.')
  }
  await prisma.redeemAttempt.create({ data: { clerkUserId } })

  const json = await request.json().catch(() => null)
  const parsed = bodySchema.safeParse(json)
  if (!parsed.success) {
    throw new ApiError('VALIDATION_ERROR', 'Ingresa un código.', parsed.error)
  }

  let accessCode = null
  for (const code of accessCodeCandidates(parsed.data.code)) {
    accessCode = await prisma.accessCode.findUnique({ where: { code } })
    if (accessCode) break
  }
  if (!accessCode) {
    throw new ApiError('NOT_FOUND', 'Código no válido. Revisa las letras con tu coordinador.')
  }

  const membership = { clerkUserId, tripId: accessCode.tripId, role: accessCode.role }
  const created =
    accessCode.role === Role.MONITOR
      ? await redeemCoordinatorCode(accessCode.id, membership)
      : // createMany + skipDuplicates instead of upsert so we know whether this is a new membership.
        (await prisma.tripMembership.createMany({ data: membership, skipDuplicates: true })).count
  if (created > 0) await forgetAccess(clerkUserId)

  if (created > 0 && accessCode.role === Role.MONITOR) {
    notifyInBackground(() => notifyMonitorJoined(accessCode.tripId, clerkUserId))
  }

  return NextResponse.json({ role: accessCode.role, tripId: accessCode.tripId })
})

/**
 * A coordinator code lets one account in: the first to redeem it takes it, in the same transaction
 * as the membership, so two people racing for one code can't both get in. A coordinator of the trip
 * already can enter it again without using it up; someone an admin removed from the trip can't use
 * the code they took to come back.
 * Returns how many memberships were created (0 or 1).
 */
async function redeemCoordinatorCode(
  accessCodeId: string,
  membership: { clerkUserId: string; tripId: string; role: Role }
): Promise<number> {
  const { clerkUserId, tripId } = membership
  return prisma.$transaction(async (tx) => {
    const existing = await tx.tripMembership.findUnique({
      where: { clerkUserId_tripId_role: { clerkUserId, tripId, role: Role.MONITOR } },
    })
    if (existing) return 0

    const { count: claimed } = await tx.accessCode.updateMany({
      where: { id: accessCodeId, usedAt: null },
      data: { usedAt: new Date(), usedByClerkUserId: clerkUserId },
    })
    if (claimed === 0) {
      throw new ApiError(
        'CONFLICT',
        'Este código de coordinador ya fue usado. Pide un código nuevo a la central de Meridiano Cero.'
      )
    }

    const { count } = await tx.tripMembership.createMany({ data: membership, skipDuplicates: true })
    return count
  })
}
