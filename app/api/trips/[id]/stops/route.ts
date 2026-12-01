import { NextRequest } from 'next/server'
import { handleTripEdit } from '@/lib/trips/edit-route'

export const dynamic = 'force-dynamic'

/**
 * PATCH /api/trips/{id}/stops
 * Rider adds / changes / removes / reorders PENDING stops on an accepted trip.
 * Body: { expected_version, stops: [{id?, address, latitude?, longitude?}], dry_run? }
 * Completed stops are kept (and keep their leg price). The driver gets a
 * `trip_updated` push and a 2-minute penalty-free cancel window.
 */
export async function PATCH(request: NextRequest, { params }: { params: { id: string } }) {
  return handleTripEdit(request, 'trip', params.id)
}
