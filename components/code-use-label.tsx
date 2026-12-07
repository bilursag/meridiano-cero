import type { AccessCode } from '@prisma/client'

/**
 * Whether a coordinator code can still be handed out: each one lets a single account in. Parent
 * and student codes are shared by the whole group, so they show nothing.
 */
export function CodeUseLabel({ code }: { code: Pick<AccessCode, 'role' | 'usedAt'> }) {
  if (code.role !== 'MONITOR') return null
  if (!code.usedAt) return <span className="text-xs text-muted-foreground">Un solo uso · disponible</span>
  const usedAt = new Date(code.usedAt).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' })
  return <span className="text-xs text-muted-foreground">Usado el {usedAt}</span>
}
