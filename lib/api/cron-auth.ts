import { ApiError } from '@/lib/api/errors'

/**
 * Vercel Cron sends `Authorization: Bearer $CRON_SECRET`. Without the secret configured the jobs
 * refuse to run rather than being public.
 */
export function requireCronSecret(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    throw new ApiError('UNAUTHENTICATED', 'No autorizado.')
  }
}
