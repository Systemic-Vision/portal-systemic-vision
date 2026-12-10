import { NextRequest, NextResponse } from 'next/server'
import { handleApiError } from '@/lib/errors'
import { logger } from '@/lib/logger'
import { resolveWaitRequest, waitRpcError } from '@/lib/trips/wait-route'

export const dynamic = 'force-dynamic'

/**
 * POST /api/trips/{id}/waits/end
 * Driver ends the running wait.
 *
 * Body: { latitude?, longitude?, client_at?, queued? }. When no wait is running
 * this returns 200 with wait: null: a queued End can arrive after the server
 * has already ended the wait (status change, trip completed).
 */
export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
  try {
    const { db, driverId, trip, body } = await resolveWaitRequest(request, params.id)

    const { data, error } = await db.rpc('end_trip_wait', {
      p_trip_id: trip.id,
      p_driver_id: driverId,
      p_client_at: body.queued ? (body.client_at ?? null) : null,
      p_latitude: body.latitude ?? null,
      p_longitude: body.longitude ?? null,
      p_queued: body.queued ?? false,
    })
    if (error) throw waitRpcError(error)

    // A composite-returning function gives a row of NULLs when it returns NULL.
    const row = Array.isArray(data) ? data[0] : data
    const wait = row && (row as { id?: string | null }).id ? row : null

    logger.info('Trip wait ended', { tripId: trip.id, ended: wait != null, queued: body.queued ?? false })
    return NextResponse.json({ success: true, wait }, { status: 200 })
  } catch (error) {
    const { response, statusCode } = handleApiError(error)
    return NextResponse.json(response, { status: statusCode })
  }
}
