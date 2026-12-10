/**
 * Shared request handling for POST /api/trips/{id}/waits/start and /end.
 */
import { NextRequest } from 'next/server'
import { resolveUserFromBearerRequest } from '@/lib/bearer-api'
import {
  AppError,
  AuthenticationError,
  AuthorizationError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '@/lib/errors'
import { validate, tripWaitActionSchema, type TripWaitActionRequest } from '@/lib/validation'
import { createUntypedServiceClient } from '@/lib/trips/edit-trip'
import { waitRpcErrorCode } from '@/lib/trips/wait-time'

export type WaitTripRow = {
  id: string
  rider_id: string | null
  driver_id: string | null
  status: string
  pickup_latitude: number | string
  pickup_longitude: number | string
  wait_config: unknown
}

export type WaitRequestContext = {
  db: ReturnType<typeof createUntypedServiceClient>
  driverId: string
  trip: WaitTripRow
  body: TripWaitActionRequest
}

/** Authenticates the driver, checks they drive this trip, and validates the body. */
export async function resolveWaitRequest(request: NextRequest, tripId: string): Promise<WaitRequestContext> {
  const auth = await resolveUserFromBearerRequest(request)
  if (!auth.ok) throw new AuthenticationError('Invalid or missing token.')

  let raw: unknown = {}
  try {
    const text = await request.text()
    raw = text ? JSON.parse(text) : {}
  } catch {
    throw new ValidationError('Invalid JSON in request body.')
  }
  const body = validate(tripWaitActionSchema, raw)

  const db = createUntypedServiceClient()
  const { data: trip, error } = await db
    .from('trips')
    .select('id, rider_id, driver_id, status, pickup_latitude, pickup_longitude, wait_config')
    .eq('id', tripId)
    .maybeSingle()
  if (error) throw error
  if (!trip) throw new NotFoundError('Trip not found.')

  const { data: driver } = await db.from('driver_profiles').select('id').eq('user_id', auth.user.id).maybeSingle()
  if (!driver || driver.id !== trip.driver_id) {
    throw new AuthorizationError('You are not the driver for this trip.')
  }

  return { db, driverId: driver.id as string, trip: trip as WaitTripRow, body }
}

/** Turns a start/end_trip_wait RPC error into an API error. */
export function waitRpcError(error: unknown): Error {
  switch (waitRpcErrorCode(error)) {
    case 'NOT_FOUND':
      return new NotFoundError('Trip not found.')
    case 'NOT_DRIVER':
      return new AuthorizationError('You are not the driver for this trip.')
    case 'WAIT_DISABLED':
      return new ConflictError('Wait time is not available on this trip.', 'WAIT_DISABLED')
    case 'TRIP_CLOSED':
      return new ConflictError('Waits can only run before pickup or during the trip.', 'TRIP_CLOSED')
    case 'WAIT_RUNNING':
      return new ConflictError('A wait is already running on this trip.', 'WAIT_RUNNING')
    default:
      return error instanceof AppError || error instanceof Error ? error : new Error('Wait update failed.')
  }
}
