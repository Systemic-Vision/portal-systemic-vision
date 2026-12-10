import { NextRequest, NextResponse } from 'next/server'
import { handleApiError, ConflictError, ValidationError } from '@/lib/errors'
import { logger } from '@/lib/logger'
import { sendNotificationsToUsers } from '@/lib/firebase/notifications'
import { describeWaitTimeRule, parseWaitTimeConfig } from '@/lib/pricing/wait-fee'
import { distanceMeters, getWaitTimeConfig } from '@/lib/trips/wait-time'
import { resolveWaitRequest, waitRpcError } from '@/lib/trips/wait-route'

export const dynamic = 'force-dynamic'

/**
 * POST /api/trips/{id}/waits/start
 * Driver starts a wait timer.
 *
 * - accepted trip: a pickup wait (rider late). The driver must be within the
 *   trip's pickup_radius_m of the pickup point.
 * - picked_up trip: an en-route wait, anywhere.
 *
 * Body: { latitude?, longitude?, client_at?, queued? }. Server time is used
 * unless the action was queued offline; then client_at is clamped by the DB.
 * 409 WAIT_RUNNING / TRIP_CLOSED / WAIT_DISABLED.
 */
export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
  try {
    const { db, driverId, trip, body } = await resolveWaitRequest(request, params.id)

    // The trip's copy decides whether waits are allowed and at what rate. The
    // live switch can still turn the feature off for trips already running.
    const config = parseWaitTimeConfig(trip.wait_config)
    const live = await getWaitTimeConfig(db)
    if (!config || !live?.enabled) {
      throw new ConflictError('Wait time is not available on this trip.', 'WAIT_DISABLED')
    }

    if (trip.status === 'accepted') {
      if (body.latitude === undefined || body.longitude === undefined) {
        throw new ValidationError('Your location is needed to start a wait at pickup.', 'LOCATION_REQUIRED')
      }
      const distance = distanceMeters(
        { lat: body.latitude, lng: body.longitude },
        { lat: Number(trip.pickup_latitude), lng: Number(trip.pickup_longitude) },
      )
      if (distance > config.pickup_radius_m) {
        throw new ConflictError(
          `You need to be within ${config.pickup_radius_m} m of the pickup point to start a wait.`,
          'TOO_FAR_FROM_PICKUP',
        )
      }
    }

    const { data: wait, error } = await db
      .rpc('start_trip_wait', {
        p_trip_id: trip.id,
        p_driver_id: driverId,
        p_client_at: body.queued ? (body.client_at ?? null) : null,
        p_latitude: body.latitude ?? null,
        p_longitude: body.longitude ?? null,
        p_queued: body.queued ?? false,
      })
      .single()
    if (error) throw waitRpcError(error)

    logger.info('Trip wait started', { tripId: trip.id, queued: body.queued ?? false })

    if (trip.rider_id) {
      const riderId = trip.rider_id
      Promise.resolve(db.from('rider_profiles').select('user_id').eq('id', riderId).maybeSingle())
        .then(({ data: rider }) => {
          if (!rider?.user_id) return
          return sendNotificationsToUsers(
            [rider.user_id],
            'Wait time started',
            `Your driver started wait time. ${describeWaitTimeRule(config)}`,
            'rider',
            { trip_id: trip.id, notification_type: 'trip_wait_started' },
          )
        })
        .catch((err) => logger.warn('Failed to send wait started push', { tripId: trip.id, error: err }))
    }

    return NextResponse.json({ success: true, wait, config }, { status: 200 })
  } catch (error) {
    const { response, statusCode } = handleApiError(error)
    return NextResponse.json(response, { status: statusCode })
  }
}
