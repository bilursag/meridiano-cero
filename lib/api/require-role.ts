import { auth } from '@clerk/nextjs/server'
import { Role } from '@prisma/client'
import { prisma } from '@/lib/db'
import { tryRedis } from '@/lib/redis'
import { ApiError } from '@/lib/api/errors'

async function requireClerkUserId(): Promise<string> {
  const { userId } = await auth()
  if (!userId) throw new ApiError('UNAUTHENTICATED', 'Debes iniciar sesión.')
  return userId
}

/** Any signed-in user, regardless of trip membership or admin status. */
export async function requireAuthenticated() {
  const clerkUserId = await requireClerkUserId()
  return { clerkUserId }
}

/** Admin can write to any trip; otherwise the caller must hold one of the given roles on it. */
export async function requireTripWrite(tripId: string, roles: Role[]) {
  const clerkUserId = await requireClerkUserId()

  const admin = await prisma.adminUser.findUnique({ where: { clerkUserId } })
  if (admin) return { clerkUserId, role: 'ADMIN' as const }

  const membership = await prisma.tripMembership.findFirst({
    where: { clerkUserId, tripId, role: { in: roles } },
  })
  if (!membership) throw new ApiError('FORBIDDEN', 'No tienes acceso a este grupo.')

  return { clerkUserId, role: membership.role }
}

export async function requireAdmin() {
  const clerkUserId = await requireClerkUserId()

  const admin = await prisma.adminUser.findUnique({ where: { clerkUserId } })
  if (!admin) throw new ApiError('FORBIDDEN', 'Se requiere acceso de administrador.')

  return { clerkUserId }
}

/**
 * requireTripAccess runs on every poll of the app's screens, so what it finds is remembered in
 * Redis for a few minutes (one hash per person). Every change to someone's memberships or admin
 * access must call forgetAccess for them; the expiry is only a backstop. Only granted access is
 * remembered: a refusal is always checked again.
 */
const ACCESS_TTL_SECONDS = 10 * 60
const accessKey = (clerkUserId: string) => `access:${clerkUserId}`
const tripField = (tripId: string) => `trip:${tripId}`
type AccessRole = Role | 'ADMIN'

/** Forgets the remembered access of these people, after their memberships or admin access change. */
export async function forgetAccess(...clerkUserIds: string[]) {
  if (!clerkUserIds.length) return
  await tryRedis((client) => client.del(...clerkUserIds.map(accessKey)))
}

async function rememberAccess(clerkUserId: string, fields: Record<string, string>) {
  await tryRedis(async (client) => {
    const pipeline = client.pipeline()
    pipeline.hset(accessKey(clerkUserId), fields)
    pipeline.expire(accessKey(clerkUserId), ACCESS_TTL_SECONDS, 'NX')
    return pipeline.exec()
  })
}

/** Admin can view any trip; otherwise the caller must have some membership on it. */
export async function requireTripAccess(tripId: string): Promise<{ clerkUserId: string; role: AccessRole }> {
  const clerkUserId = await requireClerkUserId()

  const cached = await tryRedis((client) =>
    client.hmget<Record<string, string | null>>(accessKey(clerkUserId), 'admin', tripField(tripId))
  )
  if (cached?.admin === 'yes') return { clerkUserId, role: 'ADMIN' }
  const cachedRole = cached?.[tripField(tripId)]
  if (cached?.admin === 'no' && cachedRole) return { clerkUserId, role: cachedRole as Role }

  const admin = cached?.admin === 'no' ? null : await prisma.adminUser.findUnique({ where: { clerkUserId } })
  if (admin) {
    await rememberAccess(clerkUserId, { admin: 'yes' })
    return { clerkUserId, role: 'ADMIN' as const }
  }

  // One person can hold several roles on a trip (a coordinator who is also a parent, or the store
  // review account). Answer with the one that allows the most, so an arbitrary pick never hides
  // the coordinator's screens (the roster answered 403 to the review account).
  const memberships = await prisma.tripMembership.findMany({
    where: { clerkUserId, tripId },
    select: { role: true },
  })
  const role = ROLE_PRIORITY.find((candidate) => memberships.some((membership) => membership.role === candidate))
  if (!role) throw new ApiError('FORBIDDEN', 'No tienes acceso a este grupo.')

  await rememberAccess(clerkUserId, { admin: 'no', [tripField(tripId)]: role })
  return { clerkUserId, role }
}

const ROLE_PRIORITY: Role[] = [Role.MONITOR, Role.PARENT, Role.STUDENT]
