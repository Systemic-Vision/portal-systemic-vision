'use client'

import { useQuery } from '@tanstack/react-query'
import { Timer } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { formatCurrency } from '@/lib/format'
import { formatGuyana } from '@/lib/guyana-time'
import { describeWaitTimeRule, parseWaitTimeConfig } from '@/lib/pricing/wait-fee'

type WaitRow = {
  id: string
  phase: 'pickup' | 'en_route'
  started_at: string
  ended_at: string | null
  client_started_at: string | null
  client_ended_at: string | null
  start_latitude: number | null
  start_longitude: number | null
  end_latitude: number | null
  end_longitude: number | null
  end_reason: 'driver' | 'status_change' | 'trip_completed' | null
  queued_offline: boolean
}

type TripWaitTotals = {
  wait_config: unknown
  wait_minutes_total: number | null
  wait_billable_minutes: number | null
  wait_fee: number | null
}

const END_REASON: Record<NonNullable<WaitRow['end_reason']>, string> = {
  driver: 'Ended by driver',
  status_change: 'Ended by trip status change',
  trip_completed: 'Ended when the trip completed',
}

async function fetchWaits(tripId: string): Promise<{ waits: WaitRow[]; totals: TripWaitTotals | null }> {
  const supabase = createClient()
  // Untyped: types/database.ts does not cover the wait columns.
  const db = supabase as unknown as ReturnType<typeof import('@supabase/supabase-js').createClient>
  const [waitsRes, tripRes] = await Promise.all([
    db
      .from('trip_waits')
      .select(
        'id, phase, started_at, ended_at, client_started_at, client_ended_at, start_latitude, start_longitude, end_latitude, end_longitude, end_reason, queued_offline',
      )
      .eq('trip_id', tripId)
      .order('started_at', { ascending: true }),
    db.from('trips').select('wait_config, wait_minutes_total, wait_billable_minutes, wait_fee').eq('id', tripId).maybeSingle(),
  ])
  if (waitsRes.error) throw waitsRes.error
  if (tripRes.error) throw tripRes.error
  return { waits: (waitsRes.data ?? []) as WaitRow[], totals: (tripRes.data as TripWaitTotals | null) ?? null }
}

function duration(start: string, end: string | null): string {
  const ms = (end ? Date.parse(end) : Date.now()) - Date.parse(start)
  const total = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}m ${String(s).padStart(2, '0')}s${end ? '' : ' (running)'}`
}

function Place({ lat, lng, label }: { lat: number | null; lng: number | null; label: string }) {
  if (lat == null || lng == null) return <span className="text-gray-400">{label}: no location</span>
  return (
    <a
      href={`https://www.google.com/maps?q=${lat},${lng}`}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary-strong hover:underline"
    >
      {label}: {Number(lat).toFixed(5)}, {Number(lng).toFixed(5)}
    </a>
  )
}

/**
 * Wait time log for a trip: each wait, how it ended, and the charge.
 * Renders nothing when the trip had wait time off and no waits.
 */
export function TripWaitLog({ tripId }: { tripId: string }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['trip-waits', tripId],
    queryFn: () => fetchWaits(tripId),
  })

  if (isLoading) return null
  const waits = data?.waits ?? []
  const totals = data?.totals ?? null
  const config = parseWaitTimeConfig(totals?.wait_config)
  if (!error && waits.length === 0 && !config) return null

  return (
    <div className="mt-4 rounded-lg border border-gray-200 p-4">
      <h3 className="text-sm font-semibold text-gray-900 mb-1 flex items-center gap-2">
        <Timer className="h-4 w-4 text-gray-500" />
        Wait time ({waits.length})
      </h3>
      {config && <p className="text-xs text-gray-500 mb-3">Rule on this trip: {describeWaitTimeRule(config)} Cap {config.max_billable_minutes} min.</p>}
      {error ? (
        <p className="text-sm text-red-600">Could not load wait time.</p>
      ) : (
        <>
          {waits.length === 0 ? (
            <p className="text-sm text-gray-500">No waits on this trip.</p>
          ) : (
            <ol className="space-y-3">
              {waits.map((w) => (
                <li key={w.id} className="border-l-2 border-gray-200 pl-3 text-sm">
                  <div className="flex flex-wrap items-baseline gap-x-2 text-gray-700">
                    <span className="font-medium">
                      {formatGuyana(w.started_at, 'h:mm:ss a')} – {w.ended_at ? formatGuyana(w.ended_at, 'h:mm:ss a') : 'now'}
                    </span>
                    <span className="text-gray-900">{duration(w.started_at, w.ended_at)}</span>
                    <span className="text-xs uppercase tracking-wide text-gray-500">
                      {w.phase === 'pickup' ? 'At pickup' : 'During trip'}
                    </span>
                    {w.queued_offline && (
                      <span className="text-xs rounded bg-amber-50 px-1.5 py-0.5 text-amber-800">Sent from offline queue</span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-4 text-xs">
                    <Place lat={w.start_latitude} lng={w.start_longitude} label="Start" />
                    <Place lat={w.end_latitude} lng={w.end_longitude} label="End" />
                  </div>
                  <div className="mt-1 text-xs text-gray-500">
                    {w.end_reason ? END_REASON[w.end_reason] : 'Still running'}
                    {w.queued_offline && (w.client_started_at || w.client_ended_at) && (
                      <>
                        {' · '}phone times: {w.client_started_at ? formatGuyana(w.client_started_at, 'h:mm:ss a') : '—'} –{' '}
                        {w.client_ended_at ? formatGuyana(w.client_ended_at, 'h:mm:ss a') : '—'}
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          )}
          {totals?.wait_fee != null && (
            <p className="mt-3 text-sm text-gray-900">
              Total {totals.wait_minutes_total ?? 0} min, {totals.wait_billable_minutes ?? 0} billable →{' '}
              <strong>{formatCurrency(Number(totals.wait_fee))}</strong> added to the fare
            </p>
          )}
        </>
      )}
    </div>
  )
}
