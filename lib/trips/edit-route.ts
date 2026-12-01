import { NextRequest, NextResponse } from 'next/server'
import { resolveUserFromBearerRequest } from '@/lib/bearer-api'
import { handleApiError, AuthenticationError, AuthorizationError, ValidationError } from '@/lib/errors'
import { validate, tripEditSchema } from '@/lib/validation'
import { logger } from '@/lib/logger'
import { createUntypedServiceClient, editTrip, editTripRequest } from '@/lib/trips/edit-trip'

/** Shared PATCH handler for /api/trip-requests/[id]/stops and /api/trips/[id]/stops. */
export async function handleTripEdit(request: NextRequest, kind: 'request' | 'trip', id: string) {
  try {
    const auth = await resolveUserFromBearerRequest(request)
    if (!auth.ok) {
      const { response, statusCode } = handleApiError(new AuthenticationError('Invalid or missing token.'))
      return NextResponse.json(response, { status: statusCode })
    }
    if (!auth.user.is_active) {
      const { response, statusCode } = handleApiError(new AuthorizationError('User account is inactive.'))
      return NextResponse.json(response, { status: statusCode })
    }

    let body: unknown
    try {
      body = await request.json()
    } catch {
      const { response, statusCode } = handleApiError(new ValidationError('Invalid JSON in request body.'))
      return NextResponse.json(response, { status: statusCode })
    }
    const input = validate(tripEditSchema, body)

    const db = createUntypedServiceClient()
    const result =
      kind === 'request'
        ? await editTripRequest(db, auth.user.id, id, input)
        : await editTrip(db, auth.user.id, id, input)

    if (!result.dry_run) {
      logger.info('Trip edited', {
        kind: result.kind,
        id: result.id,
        editVersion: result.applied?.edit_version,
        oldFare: result.current.estimated_fare,
        newFare: result.quote.estimated_fare,
        fareStatus: result.quote.fare_status,
      })
    }
    return NextResponse.json(result, { status: 200 })
  } catch (error) {
    const { response, statusCode } = handleApiError(error)
    return NextResponse.json(response, { status: statusCode })
  }
}
