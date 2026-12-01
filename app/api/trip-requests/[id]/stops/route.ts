import { NextRequest } from 'next/server'
import { handleTripEdit } from '@/lib/trips/edit-route'

export const dynamic = 'force-dynamic'

/**
 * PATCH /api/trip-requests/{id}/stops
 * Rider edits a trip request that is still waiting for a driver (pickup + stops).
 * Body: { expected_version, pickup?, stops: [{id?, address, latitude?, longitude?}], dry_run? }
 * If a driver accepted in the meantime, the edit is applied to the new trip when
 * nothing has happened on it yet (pickup changes are then refused).
 */
export async function PATCH(request: NextRequest, { params }: { params: { id: string } }) {
  return handleTripEdit(request, 'request', params.id)
}
