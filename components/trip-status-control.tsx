'use client'

import { useState } from 'react'
import { RotateCcwIcon, TriangleAlertIcon } from 'lucide-react'
import { toast } from 'sonner'
import type { TripStatus } from '@prisma/client'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { chileLongDate } from '@/lib/dates'
import { tripStatusLabels } from '@/lib/labels'
import { tripHasStarted, tripIsWithinOpenWindow } from '@/lib/trip-status'

// "Pendiente" is here so an admin can undo a trip started by mistake; "En ruta" follows the
// coordinator's activity buttons.
const STATUS_OPTIONS: TripStatus[] = ['PENDING', 'IN_ACTIVITY', 'RESTING', 'FINISHED']
const REOPEN_OPTIONS: TripStatus[] = ['PENDING', 'IN_ACTIVITY', 'RESTING']

type TripForStatus = {
  id: string
  name: string
  status: TripStatus
  startDate: string | Date
  endDate: string | Date
}

/**
 * The trip's status in the panel. Finishing asks for confirmation first, with a louder warning
 * when the trip hasn't left yet or hasn't reached its last day; a finished trip shows "Reabrir
 * grupo" instead, for a group closed by mistake (the platform allows it while its dates last).
 */
export function TripStatusControl<T extends TripForStatus>({ trip, onChanged }: { trip: T; onChanged: (trip: T) => void }) {
  const [saving, setSaving] = useState(false)
  const [finishOpen, setFinishOpen] = useState(false)
  const [reopenOpen, setReopenOpen] = useState(false)
  const [reopenTo, setReopenTo] = useState<TripStatus>('PENDING')
  const [error, setError] = useState<string | null>(null)

  const now = new Date()
  const startDate = new Date(trip.startDate)
  const endDate = new Date(trip.endDate)
  const started = tripHasStarted({ startDate }, now)
  const beforeLastDay = now < endDate
  const canReopen = tripIsWithinOpenWindow({ endDate }, now)

  async function saveStatus(status: TripStatus): Promise<boolean> {
    setSaving(true)
    setError(null)
    const res = await fetch(`/api/v1/trips/${trip.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    }).catch(() => null)
    const data = await res?.json().catch(() => null)
    setSaving(false)
    if (!res?.ok) {
      const message = data?.error?.message ?? 'No se pudo cambiar el estado. Intenta de nuevo.'
      setError(message)
      toast.error(message)
      return false
    }
    onChanged(data.trip)
    return true
  }

  function handleSelect(status: TripStatus) {
    if (status === trip.status) return
    if (status === 'FINISHED') {
      setError(null)
      setFinishOpen(true)
      return
    }
    void saveStatus(status)
  }

  async function handleFinish() {
    if (await saveStatus('FINISHED')) {
      setFinishOpen(false)
      toast.success('Grupo finalizado.')
    }
  }

  function openReopen() {
    setError(null)
    setReopenTo(started ? 'IN_ACTIVITY' : 'PENDING')
    setReopenOpen(true)
  }

  async function handleReopen() {
    if (await saveStatus(reopenTo)) {
      setReopenOpen(false)
      toast.success(`Grupo reabierto como «${tripStatusLabels[reopenTo]}».`)
    }
  }

  if (trip.status === 'FINISHED') {
    return (
      <>
        <Button variant="outline" size="sm" onClick={openReopen}>
          <RotateCcwIcon />
          Reabrir grupo
        </Button>
        <Dialog open={reopenOpen} onOpenChange={setReopenOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>¿Reabrir «{trip.name}»?</DialogTitle>
              <DialogDescription>
                El grupo vuelve a estar activo. Los apoderados y estudiantes lo verán en curso, los coordinadores podrán
                compartir la ubicación y marcar actividades, y el grupo vuelve al mapa y a las alertas de «sin señal».
                Las personas y los códigos del grupo no cambian.
              </DialogDescription>
            </DialogHeader>
            {canReopen ? (
              <div className="flex flex-col gap-2">
                <Label htmlFor="reopen-status">Estado al reabrir</Label>
                <Select value={reopenTo} onValueChange={(value) => setReopenTo(value as TripStatus)}>
                  <SelectTrigger id="reopen-status" className="w-48">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {REOPEN_OPTIONS.map((status) => (
                      <SelectItem key={status} value={status}>
                        {tripStatusLabels[status]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {started
                    ? 'Elige cómo está el grupo ahora.'
                    : `El grupo sale el ${chileLongDate(startDate)}: «Pendiente» lo deja como si la gira no hubiera comenzado.`}
                </p>
              </div>
            ) : (
              <Warning>
                Las fechas de este grupo terminaron el {chileLongDate(endDate)}, así que el sistema lo volvería a
                finalizar. Para reabrirlo, primero cambia la fecha de término con «Editar grupo».
              </Warning>
            )}
            {error && canReopen ? <p className="text-sm text-destructive">{error}</p> : null}
            <DialogFooter>
              <Button variant="outline" onClick={() => setReopenOpen(false)} disabled={saving}>
                Cancelar
              </Button>
              <Button onClick={handleReopen} disabled={saving || !canReopen}>
                {saving ? 'Reabriendo…' : 'Reabrir grupo'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </>
    )
  }

  return (
    <>
      <Select value={trip.status} onValueChange={(value) => handleSelect(value as TripStatus)} disabled={saving}>
        <SelectTrigger className="w-40">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {STATUS_OPTIONS.map((status) => (
            <SelectItem key={status} value={status}>
              {tripStatusLabels[status]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Dialog open={finishOpen} onOpenChange={setFinishOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>¿Finalizar «{trip.name}»?</DialogTitle>
            <DialogDescription>
              Los apoderados y estudiantes verán la gira como Completada, los coordinadores dejarán de compartir la
              ubicación y no podrán marcar actividades, y el grupo sale del mapa.
            </DialogDescription>
          </DialogHeader>
          {!started ? (
            <Warning>
              Este grupo todavía no comienza: sale el {chileLongDate(startDate)}. Finalízalo solo si el viaje se canceló.
            </Warning>
          ) : beforeLastDay ? (
            <Warning>La gira termina el {chileLongDate(endDate)}. ¿Seguro que quieres cerrarla antes?</Warning>
          ) : null}
          <p className="text-sm text-muted-foreground">
            Si fue un error, puedes reabrirlo con «Reabrir grupo» mientras no terminen sus fechas.
          </p>
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setFinishOpen(false)} disabled={saving}>
              Cancelar
            </Button>
            <Button variant="destructive" onClick={handleFinish} disabled={saving}>
              {saving ? 'Finalizando…' : 'Finalizar grupo'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
      <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
      <p>{children}</p>
    </div>
  )
}
