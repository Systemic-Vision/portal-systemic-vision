'use client'

import { useQuery } from '@tanstack/react-query'
import { Radar } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { formatGuyana } from '@/lib/guyana-time'
import { parseTripDispatchConfig, radiusAt } from '@/lib/trips/dispatch-config'

/** Columns the trip requests list embeds for dispatch. */
export const TRIP_REQUEST_DISPATCH_SELECT =
  'dispatch_state:trip_request_dispatch_state(pushed_radius_km, initial_eligible_count), dispatch_log:trip_request_dispatch_log(count)'

export type TripRequestDispatchFields = {
  status: string
  created_at: string
  expires_at: string | null
  dispatch_config?: unknown
  dispatch_state?: { pushed_radius_km: number; initial_eligible_count: number | null } | null
  dispatch_log?: { count: number }[] | null
}

const km = (v: number) => `${Number(v.toFixed(2))} km`

/** Mode, radius and push count for one request, worked out from its snapshot. */
export function describeDispatch(r: TripRequestDispatchFields) {
  const raw = r.dispatch_config as { mode?: string } | null | undefined
  const config = parseTripDispatchConfig(r.dispatch_config)
  const mode: 'nearby' | 'all' = raw?.mode === 'nearby' ? 'nearby' : 'all'
  const pushed = r.dispatch_log?.[0]?.count ?? 0

  let radius: string | null = null
  if (mode === 'nearby' && config) {
    const open = r.status === 'requested' && (!r.expires_at || Date.parse(r.expires_at) > Date.now())
    const end = open ? Date.now() : Math.min(Date.now(), r.expires_at ? Date.parse(r.expires_at) : Date.now())
    const current = radiusAt(config, (end - Date.parse(r.created_at)) / 1000)
    radius = open
      ? `${km(config.base_radius_km)} → ${km(current)} now`
      : `${km(config.base_radius_km)} → ${km(r.dispatch_state?.pushed_radius_km || current)}`
  }
  return { mode, radius, pushed, initialEligible: r.dispatch_state?.initial_eligible_count ?? null }
}

export function TripRequestDispatchCell({ request }: { request: TripRequestDispatchFields }) {
  const d = describeDispatch(request)
  return (
    <div className="text-xs space-y-0.5">
      <span
        className={`inline-flex items-center px-2 py-0.5 rounded-full font-medium ${
          d.mode === 'nearby' ? 'bg-info-soft text-info-soft-foreground' : 'bg-muted text-secondary-foreground'
        }`}
      >
        {d.mode === 'nearby' ? 'Nearby' : 'All drivers'}
      </span>
      {d.radius && <div className="text-gray-600">{d.radius}</div>}
      <div className="text-gray-500">
        {d.pushed} pushed
        {d.initialEligible === 0 && <span className="text-red-600"> · none at creation</span>}
      </div>
    </div>
  )
}

type LogRow = {
  id: string
  reason: 'created' | 'expanded' | 'pickup_changed'
  radius_km: number | null
  driver_distance_km: number | null
  result: 'pending' | 'sent' | 'failed' | 'invalid_token' | 'no_token'
  error: string | null
  attempts: number
  claimed_at: string
  sent_at: string | null
  driver: { id: string; user: { full_name: string | null; phone_number: string | null } | null } | null
}

const REASON: Record<LogRow['reason'], string> = {
  created: 'Created',
  expanded: 'Radius grew',
  pickup_changed: 'Pickup moved',
}

const RESULT: Record<LogRow['result'], { label: string; className: string }> = {
  sent: { label: 'Sent', className: 'text-emerald-700' },
  pending: { label: 'Pending', className: 'text-gray-600' },
  failed: { label: 'Failed', className: 'text-red-700' },
  invalid_token: { label: 'Stale token', className: 'text-red-700' },
  no_token: { label: 'No push token', className: 'text-amber-800' },
}

async function fetchLog(tripRequestId: string): Promise<LogRow[]> {
  // Untyped: types/database.ts does not cover the dispatch tables.
  const db = createClient() as unknown as ReturnType<typeof import('@supabase/supabase-js').createClient>
  const { data, error } = await db
    .from('trip_request_dispatch_log')
    .select(
      'id, reason, radius_km, driver_distance_km, result, error, attempts, claimed_at, sent_at, driver:driver_id(id, user:user_id(full_name, phone_number))',
    )
    .eq('trip_request_id', tripRequestId)
    .order('claimed_at', { ascending: true })
  if (error) throw error
  return (data ?? []) as unknown as LogRow[]
}

/** Who was pushed about a request, when, and why: answers "why didn't I get that trip?". */
export function TripRequestDispatchLog({ request }: { request: TripRequestDispatchFields & { id: string } }) {
  const { data: rows, isLoading, error } = useQuery({
    queryKey: ['trip-request-dispatch-log', request.id],
    queryFn: () => fetchLog(request.id),
  })
  const d = describeDispatch(request)

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold text-gray-900 flex items-center gap-2">
        <Radar className="h-4 w-4 text-gray-500" aria-hidden />
        Dispatch
      </h3>
      <div className="rounded-lg border border-gray-200 p-3 text-sm space-y-2">
        <p className="text-gray-700">
          {d.mode === 'nearby' ? 'Nearby drivers' : 'All drivers'}
          {d.radius ? ` · ${d.radius}` : ''}
          {d.initialEligible != null ? ` · ${d.initialEligible} reachable at creation` : ''}
        </p>
        {isLoading && <p className="text-gray-500">Loading push log…</p>}
        {error && <p className="text-red-700">Could not load the push log.</p>}
        {rows && rows.length === 0 && <p className="text-gray-500">No driver was pushed about this request.</p>}
        {rows && rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="min-w-full text-xs">
              <thead>
                <tr className="text-left text-gray-500">
                  <th className="py-1 pr-3 font-medium">Driver</th>
                  <th className="py-1 pr-3 font-medium">Why</th>
                  <th className="py-1 pr-3 font-medium">Radius</th>
                  <th className="py-1 pr-3 font-medium">Distance</th>
                  <th className="py-1 pr-3 font-medium">Result</th>
                  <th className="py-1 font-medium">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td className="py-1.5 pr-3 text-gray-900">
                      {row.driver?.user?.full_name ?? 'Unknown driver'}
                      {row.driver?.user?.phone_number && (
                        <span className="block text-gray-500">{row.driver.user.phone_number}</span>
                      )}
                    </td>
                    <td className="py-1.5 pr-3 text-gray-700">{REASON[row.reason]}</td>
                    <td className="py-1.5 pr-3 text-gray-700">{row.radius_km != null ? km(Number(row.radius_km)) : '—'}</td>
                    <td className="py-1.5 pr-3 text-gray-700">
                      {row.driver_distance_km != null ? km(Number(row.driver_distance_km)) : '—'}
                    </td>
                    <td className={`py-1.5 pr-3 ${RESULT[row.result].className}`} title={row.error ?? undefined}>
                      {RESULT[row.result].label}
                      {row.attempts > 0 ? ` (retry ${row.attempts})` : ''}
                    </td>
                    <td className="py-1.5 text-gray-500 whitespace-nowrap">
                      {formatGuyana(row.sent_at ?? row.claimed_at, 'h:mm:ss a')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
