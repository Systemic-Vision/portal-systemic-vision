import { NextRequest, NextResponse } from 'next/server'
import { resolveUserFromBearerRequest } from '@/lib/bearer-api'
import { handleApiError, AuthenticationError, AuthorizationError, NotFoundError } from '@/lib/errors'
import { createUntypedServiceClient } from '@/lib/trips/edit-trip'

export const dynamic = 'force-dynamic'

/**
 * POST /api/trips/{id}/edits/{editId}/ack
 * Driver acknowledges a rider edit ("Got it" on the Trip Updated sheet).
 * Acknowledging also acknowledges every earlier edit on the trip.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: { id: string; editId: string } },
) {
  try {
    const auth = await resolveUserFromBearerRequest(request)
    if (!auth.ok) {
      const { response, statusCode } = handleApiError(new AuthenticationError('Invalid or missing token.'))
      return NextResponse.json(response, { status: statusCode })
    }
    const db = createUntypedServiceClient()

    const { data: trip } = await db.from('trips').select('id, driver_id').eq('id', params.id).maybeSingle()
    if (!trip) throw new NotFoundError('Trip not found.')
    const { data: driver } = await db
      .from('driver_profiles')
      .select('id')
      .eq('user_id', auth.user.id)
      .maybeSingle()
    if (!driver || driver.id !== trip.driver_id) {
      throw new AuthorizationError('You are not the driver for this trip.')
    }

    const { data: edit } = await db
      .from('trip_edits')
      .select('id, created_at')
      .eq('id', params.editId)
      .eq('trip_id', params.id)
      .maybeSingle()
    if (!edit) throw new NotFoundError('Edit not found.')

    const now = new Date().toISOString()
    const { error } = await db
      .from('trip_edits')
      .update({ driver_acknowledged_at: now })
      .eq('trip_id', params.id)
      .is('driver_acknowledged_at', null)
      .lte('created_at', edit.created_at)
    if (error) throw error

    return NextResponse.json({ success: true, acknowledged_at: now }, { status: 200 })
  } catch (error) {
    const { response, statusCode } = handleApiError(error)
    return NextResponse.json(response, { status: statusCode })
  }
}
