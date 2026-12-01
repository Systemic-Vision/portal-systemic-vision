'use client'

import { useQuery } from '@tanstack/react-query'
import { History } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { formatCurrency } from '@/lib/format'
import { formatGuyana } from '@/lib/guyana-time'

type SnapshotStop = {
  id: string
  sequence: number
  address: string
  status: 'pending' | 'completed' | 'skipped'
  leg_fare: number | null
  leg_fare_status: 'PRICED' | 'NEGOTIATE' | null
}

type Snapshot = {
  pickup: { address: string | null } | null
  stops: SnapshotStop[]
}

type TripEditRow = {
  id: string
  phase: 'pre_accept' | 'post_accept'
  edit_version: number
  before: Snapshot
  after: Snapshot
  old_fare: number | null
  new_fare: number | null
  old_fare_status: string | null
  new_fare_status: string | null
  driver_acknowledged_at: string | null
  created_at: string
  actor: { full_name: string | null } | null
}

function fareLabel(fare: number | null, status: string | null): string {
  if (status === 'NEGOTIATE' || fare == null) return 'Negotiate'
  return formatCurrency(Number(fare))
}

function stopList(s: Snapshot): string[] {
  return [...(s?.stops ?? [])]
    .sort((a, b) => a.sequence - b.sequence)
    .map((st) => `${st.address}${st.status !== 'pending' ? ` (${st.status})` : ''}`)
}

async function fetchEdits(tripId?: string, tripRequestId?: string): Promise<TripEditRow[]> {
  const supabase = createClient()
  let q = supabase
    .from('trip_edits')
    .select('id, phase, edit_version, before, after, old_fare, new_fare, old_fare_status, new_fare_status, driver_acknowledged_at, created_at, actor:actor_user_id (full_name)')
    .order('created_at', { ascending: true })
  if (tripId && tripRequestId) {
    q = q.or(`trip_id.eq.${tripId},trip_request_id.eq.${tripRequestId}`)
  } else if (tripId) {
    q = q.eq('trip_id', tripId)
  } else if (tripRequestId) {
    q = q.eq('trip_request_id', tripRequestId)
  }
  const { data, error } = await q
  if (error) throw error
  return (data ?? []) as unknown as TripEditRow[]
}

/**
 * Timeline of rider edits (stops / pickup / fare) for a trip and/or its request.
 * Renders nothing when there are no edits.
 */
export function TripEditHistory({ tripId, tripRequestId }: { tripId?: string; tripRequestId?: string | null }) {
  const { data: edits = [], isLoading, error } = useQuery({
    queryKey: ['trip-edits', tripId ?? null, tripRequestId ?? null],
    queryFn: () => fetchEdits(tripId, tripRequestId ?? undefined),
    enabled: Boolean(tripId || tripRequestId),
  })

  if (isLoading || (!error && edits.length === 0)) return null

  return (
    <div className="mt-4 rounded-lg border border-gray-200 p-4">
      <h3 className="text-sm font-semibold text-gray-900 mb-3 flex items-center gap-2">
        <History className="h-4 w-4 text-gray-500" />
        Edit history ({edits.length})
      </h3>
      {error ? (
        <p className="text-sm text-red-600">Could not load edit history.</p>
      ) : (
        <ol className="space-y-4">
          {edits.map((e) => {
            const before = stopList(e.before)
            const after = stopList(e.after)
            const pickupChanged = e.before?.pickup?.address !== e.after?.pickup?.address
            return (
              <li key={e.id} className="border-l-2 border-gray-200 pl-3 text-sm">
                <div className="flex flex-wrap items-baseline gap-x-2 text-gray-700">
                  <span className="font-medium">
                    {formatGuyana(e.created_at, 'MMM d, h:mm:ss a')}
                  </span>
                  <span className="text-xs uppercase tracking-wide text-gray-500">
                    {e.phase === 'pre_accept' ? 'Before acceptance' : 'During trip'} · v{e.edit_version}
                  </span>
                  {e.actor?.full_name && <span className="text-gray-500">by {e.actor.full_name}</span>}
                </div>
                <div className="mt-1 text-gray-900">
                  Fare: {fareLabel(e.old_fare, e.old_fare_status)} → <strong>{fareLabel(e.new_fare, e.new_fare_status)}</strong>
                </div>
                {pickupChanged && (
                  <div className="mt-1 text-gray-700">
                    Pickup: {e.before?.pickup?.address ?? '—'} → {e.after?.pickup?.address ?? '—'}
                  </div>
                )}
                <div className="mt-1 grid gap-2 sm:grid-cols-2">
                  <div>
                    <div className="text-xs font-medium text-gray-500">Before</div>
                    <ol className="list-decimal pl-5 text-gray-600">
                      {before.map((s, i) => <li key={i}>{s}</li>)}
                    </ol>
                  </div>
                  <div>
                    <div className="text-xs font-medium text-gray-500">After</div>
                    <ol className="list-decimal pl-5 text-gray-900">
                      {after.map((s, i) => <li key={i}>{s}</li>)}
                    </ol>
                  </div>
                </div>
                {e.phase === 'post_accept' && (
                  <div className="mt-1 text-xs text-gray-500">
                    {e.driver_acknowledged_at
                      ? `Driver acknowledged ${formatGuyana(e.driver_acknowledged_at, 'h:mm:ss a')}`
                      : 'Not acknowledged by driver'}
                  </div>
                )}
              </li>
            )
          })}
        </ol>
      )}
    </div>
  )
}
