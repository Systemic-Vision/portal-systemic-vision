/**
 * Rider edits of trip requests (pre-accept) and active trips (post-accept).
 *
 * Pricing: sum of per-leg fares (see lib/pricing/quote-route.ts). On an active trip,
 * legs ending at completed stops keep their stored leg_fare; only legs after the last
 * completed stop (or the pickup) are repriced.
 *
 * The DB change is applied atomically by the apply_trip_edit RPC (service_role only),
 * which re-checks version, status and stop locks under row locks.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { ConflictError, AuthorizationError, NotFoundError, ValidationError, AppError } from '@/lib/errors'
import { logger } from '@/lib/logger'
import { sendNotificationsToUsers } from '@/lib/firebase/notifications'
import {
  quoteLegs,
  summarize,
  type FareStatus,
  type LatLng,
  type LegQuote,
} from '@/lib/pricing/quote-route'
import type { TripEditRequest } from '@/lib/validation'

// Untyped: the hand-written types/database.ts does not cover the new columns / RPC.
type Db = SupabaseClient

export function createUntypedServiceClient(): Db {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('Missing Supabase environment variables')
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export type TripEditConfig = {
  enabled: boolean
  minDriverBuild: number
  maxStops: number
}

export async function getTripEditConfig(db: Db): Promise<TripEditConfig> {
  const { data, error } = await db
    .from('system_config')
    .select('key, value')
    .in('key', ['trip_edits.enabled', 'trip_edits.min_driver_build', 'trip_stops.max'])
  if (error) {
    logger.warn('trip edit config read failed; edits disabled', { error })
    return { enabled: false, minDriverBuild: 0, maxStops: 10 }
  }
  const map = new Map((data ?? []).map((r: { key: string; value: unknown }) => [r.key, r.value]))
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  return {
    enabled: map.get('trip_edits.enabled') === true,
    minDriverBuild: num(map.get('trip_edits.min_driver_build'), 0),
    maxStops: num(map.get('trip_stops.max'), 10),
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type StopRow = {
  id: string
  sequence: number
  address: string
  latitude: number | null
  longitude: number | null
  status: 'pending' | 'completed' | 'skipped'
  completed_at: string | null
  completed_latitude: number | null
  completed_longitude: number | null
  leg_distance_km: number | null
  leg_fare: number | null
  leg_fare_status: FareStatus | null
}

export type QuotedLeg = {
  stop_id: string | null
  address: string
  latitude: number | null
  longitude: number | null
  distance_km: number | null
  fare: number | null
  fare_status: FareStatus
  /** true for legs ending at an already-completed stop (price kept) */
  locked: boolean
}

export type EditQuote = {
  estimated_fare: number | null
  fare_status: FareStatus
  estimated_distance_km: number
  legs: QuotedLeg[]
}

export type EditResult = {
  kind: 'request' | 'trip'
  id: string
  dry_run: boolean
  current: { estimated_fare: number | null; fare_status: FareStatus; edit_version: number }
  quote: EditQuote
  /** Present when applied */
  applied?: {
    edit_id: string
    edit_version: number
    free_cancel_until: string | null
  }
}

const STOP_SELECT =
  'id, sequence, address, latitude, longitude, status, completed_at, completed_latitude, completed_longitude, leg_distance_km, leg_fare, leg_fare_status'

const RPC_ERROR_CODES: Record<string, { status: number; message: string }> = {
  NOT_FOUND: { status: 404, message: 'Trip not found.' },
  REQUEST_ACCEPTED: { status: 409, message: 'A driver has just accepted this trip.' },
  REQUEST_CLOSED: { status: 409, message: 'This trip request is no longer active.' },
  TRIP_CLOSED: { status: 409, message: 'This trip can no longer be edited.' },
  VERSION_CONFLICT: { status: 409, message: 'This trip was changed. Please review the latest version.' },
  STOP_LOCKED: { status: 409, message: 'A stop was completed by your driver. Please review the latest version.' },
  PICKUP_LOCKED: { status: 409, message: 'Pickup cannot be changed after a driver accepts.' },
  NO_STOPS: { status: 400, message: 'At least one drop-off is required.' },
  TOO_MANY_STOPS: { status: 400, message: 'Too many drop-offs.' },
  DUPLICATE_STOP: { status: 400, message: 'A stop was listed twice.' },
}

function rpcError(err: { message?: string } | null): AppError {
  const code = Object.keys(RPC_ERROR_CODES).find((c) => err?.message?.includes(c))
  if (!code) {
    logger.error('apply_trip_edit failed', err)
    return new AppError('Could not update trip.', 500, 'TRIP_EDIT_FAILED')
  }
  const { status, message } = RPC_ERROR_CODES[code]
  return new AppError(message, status, code)
}

function toQuotedLeg(leg: LegQuote, stopId: string | null): QuotedLeg {
  return {
    stop_id: stopId,
    address: leg.address,
    latitude: leg.latitude,
    longitude: leg.longitude,
    distance_km: leg.distanceKm,
    fare: leg.fare,
    fare_status: leg.status,
    locked: false,
  }
}

/** `id` (trips only) marks a kept pending stop, which apply_trip_edit updates in place. */
function legsToRpcStops(legs: QuotedLeg[]) {
  return legs.map((l) => ({
    ...(l.stop_id ? { id: l.stop_id } : {}),
    address: l.address,
    latitude: l.latitude,
    longitude: l.longitude,
    leg_distance_km: l.distance_km,
    leg_fare: l.fare,
    leg_fare_status: l.fare_status,
  }))
}

async function riderProfileIdForUser(db: Db, userId: string): Promise<string> {
  const { data } = await db.from('rider_profiles').select('id').eq('user_id', userId).maybeSingle()
  if (!data) throw new NotFoundError('Rider profile not found.')
  return data.id as string
}

// ---------------------------------------------------------------------------
// Pre-accept: trip request
// ---------------------------------------------------------------------------

export async function editTripRequest(
  db: Db,
  userId: string,
  requestId: string,
  body: TripEditRequest,
): Promise<EditResult> {
  const config = await getTripEditConfig(db)
  if (!config.enabled) throw new AuthorizationError('Trip editing is not available.', 'TRIP_EDITS_DISABLED')

  const riderId = await riderProfileIdForUser(db, userId)

  const { data: req, error } = await db
    .from('trip_requests')
    .select('id, rider_id, status, expires_at, pickup_latitude, pickup_longitude, estimated_fare, fare_status, edit_version')
    .eq('id', requestId)
    .maybeSingle()
  if (error || !req) throw new NotFoundError('Trip request not found.')
  if (req.rider_id !== riderId) throw new AuthorizationError('This is not your trip request.')

  if (req.status === 'accepted') {
    return fallThroughToTrip(db, userId, requestId, body)
  }
  if (req.status !== 'requested') {
    throw new ConflictError(RPC_ERROR_CODES.REQUEST_CLOSED.message, 'REQUEST_CLOSED')
  }
  if (req.edit_version !== body.expected_version) {
    throw new ConflictError(RPC_ERROR_CODES.VERSION_CONFLICT.message, 'VERSION_CONFLICT')
  }
  if (body.stops.length < 1) throw new ValidationError('At least one drop-off is required.', 'NO_STOPS')
  if (body.stops.length > config.maxStops) {
    throw new ValidationError(`Cannot exceed ${config.maxStops} drop-offs.`, 'TOO_MANY_STOPS')
  }

  const origin: LatLng = body.pickup
    ? { lat: body.pickup.latitude, lng: body.pickup.longitude }
    : { lat: Number(req.pickup_latitude), lng: Number(req.pickup_longitude) }

  const legs = (await quoteLegs(origin, body.stops)).map((l, i) => toQuotedLeg(l, body.stops[i].id ?? null))
  const totals = summarize(legs.map((l) => ({ distanceKm: l.distance_km, fare: l.fare, status: l.fare_status })))
  const quote: EditQuote = {
    estimated_fare: totals.totalFare,
    fare_status: totals.fareStatus,
    estimated_distance_km: totals.totalDistanceKm,
    legs,
  }
  const current = {
    estimated_fare: req.estimated_fare == null ? null : Number(req.estimated_fare),
    fare_status: (req.fare_status ?? 'PRICED') as FareStatus,
    edit_version: req.edit_version as number,
  }

  if (body.dry_run) return { kind: 'request', id: requestId, dry_run: true, current, quote }

  const { data: rpc, error: rpcErr } = await db.rpc('apply_trip_edit', {
    p_kind: 'request',
    p_id: requestId,
    p_expected_version: body.expected_version,
    p_actor: userId,
    p_pickup: body.pickup ?? null,
    p_anchor_stop_id: null,
    p_kept_stop_ids: null,
    p_stops: legsToRpcStops(legs),
    p_total_fare: quote.estimated_fare,
    p_fare_status: quote.fare_status,
    p_total_distance: quote.estimated_distance_km,
  })

  if (rpcErr) {
    // Accepted between our read and the lock: apply to the trip instead.
    if (rpcErr.message?.includes('REQUEST_ACCEPTED')) {
      return fallThroughToTrip(db, userId, requestId, body)
    }
    throw rpcError(rpcErr)
  }

  const r = rpc as { edit_id: string; edit_version: number; free_cancel_until: string | null }
  return {
    kind: 'request',
    id: requestId,
    dry_run: false,
    current,
    quote,
    applied: { edit_id: r.edit_id, edit_version: r.edit_version, free_cancel_until: null },
  }
}

/**
 * The rider edited a request that a driver accepted meanwhile. Apply the same stop
 * list to the new trip, provided nothing has happened on the trip yet.
 */
async function fallThroughToTrip(
  db: Db,
  userId: string,
  requestId: string,
  body: TripEditRequest,
): Promise<EditResult> {
  if (body.pickup) {
    throw new ConflictError(RPC_ERROR_CODES.PICKUP_LOCKED.message, 'PICKUP_LOCKED')
  }
  const { data: trip } = await db
    .from('trips')
    .select('id, edit_version')
    .eq('request_id', requestId)
    .in('status', ['accepted', 'arrived', 'picked_up'])
    .maybeSingle()
  if (!trip || trip.edit_version !== 0) {
    throw new ConflictError(RPC_ERROR_CODES.REQUEST_ACCEPTED.message, 'REQUEST_ACCEPTED')
  }
  // Request stop ids are not trip stop ids; send as fresh stops.
  const stops = body.stops.map(({ id: _id, ...rest }) => rest)
  return editTrip(db, userId, trip.id as string, { ...body, expected_version: 0, stops })
}

// ---------------------------------------------------------------------------
// Post-accept: active trip
// ---------------------------------------------------------------------------

export async function editTrip(
  db: Db,
  userId: string,
  tripId: string,
  body: TripEditRequest,
): Promise<EditResult> {
  const config = await getTripEditConfig(db)
  if (!config.enabled) throw new AuthorizationError('Trip editing is not available.', 'TRIP_EDITS_DISABLED')
  if (body.pickup) throw new ConflictError(RPC_ERROR_CODES.PICKUP_LOCKED.message, 'PICKUP_LOCKED')

  const riderId = await riderProfileIdForUser(db, userId)

  const { data: trip, error } = await db
    .from('trips')
    .select('id, rider_id, driver_id, status, pickup_latitude, pickup_longitude, estimated_fare, fare_status, edit_version')
    .eq('id', tripId)
    .maybeSingle()
  if (error || !trip) throw new NotFoundError('Trip not found.')
  if (trip.rider_id !== riderId) throw new AuthorizationError('This is not your trip.')
  if (!['accepted', 'arrived', 'picked_up'].includes(trip.status as string)) {
    throw new ConflictError(RPC_ERROR_CODES.TRIP_CLOSED.message, 'TRIP_CLOSED')
  }
  if (trip.edit_version !== body.expected_version) {
    throw new ConflictError(RPC_ERROR_CODES.VERSION_CONFLICT.message, 'VERSION_CONFLICT')
  }

  // Driver must run an app version that can show the change.
  const { data: driver } = await db
    .from('driver_profiles')
    .select('id, user_id, app_build')
    .eq('id', trip.driver_id)
    .maybeSingle()
  // Builds that can show edits report app_build at startup, so a missing value means
  // an older app (one that completes stops by sequence, which an edit renumbers).
  const appBuild = (driver?.app_build as number | null | undefined) ?? null
  if (appBuild == null || appBuild < config.minDriverBuild) {
    throw new ConflictError("Your driver's app can't receive trip changes yet.", 'DRIVER_APP_OUTDATED')
  }

  const { data: stopRows, error: stopsErr } = await db
    .from('trip_stops')
    .select(STOP_SELECT)
    .eq('trip_id', tripId)
    .order('sequence')
  if (stopsErr) throw stopsErr
  const allStops = (stopRows ?? []) as StopRow[]
  const done = allStops
    .filter((s) => s.status !== 'pending')
    .sort((a, b) => (a.completed_at ?? '').localeCompare(b.completed_at ?? '') || a.sequence - b.sequence)
  const pendingById = new Map(allStops.filter((s) => s.status === 'pending').map((s) => [s.id, s]))

  // Every id the client sends must be a still-pending stop on this trip.
  const keptIds: string[] = []
  for (const s of body.stops) {
    if (!s.id) continue
    if (keptIds.includes(s.id)) {
      throw new ValidationError(RPC_ERROR_CODES.DUPLICATE_STOP.message, 'DUPLICATE_STOP')
    }
    if (pendingById.has(s.id)) {
      keptIds.push(s.id)
      continue
    }
    if (allStops.some((x) => x.id === s.id)) {
      throw new ConflictError(RPC_ERROR_CODES.STOP_LOCKED.message, 'STOP_LOCKED')
    }
    throw new ValidationError('Unknown stop id.', 'UNKNOWN_STOP')
  }

  if (done.length + body.stops.length < 1) throw new ValidationError('At least one drop-off is required.', 'NO_STOPS')
  if (done.length + body.stops.length > config.maxStops) {
    throw new ValidationError(`Cannot exceed ${config.maxStops} drop-offs.`, 'TOO_MANY_STOPS')
  }

  const pickup: LatLng = { lat: Number(trip.pickup_latitude), lng: Number(trip.pickup_longitude) }
  const completed = done.filter((s) => s.status === 'completed')
  const anchor = completed.length ? completed[completed.length - 1] : null

  // Locked legs: completed stops keep their price. Legacy trips (created before leg
  // pricing existed) have no stored leg prices, so price those legs once now.
  let lockedLegs: QuotedLeg[] = completed.map((s) => ({
    stop_id: s.id,
    address: s.address,
    latitude: s.latitude,
    longitude: s.longitude,
    distance_km: s.leg_distance_km == null ? null : Number(s.leg_distance_km),
    fare: s.leg_fare == null ? null : Number(s.leg_fare),
    fare_status: (s.leg_fare_status ?? 'NEGOTIATE') as FareStatus,
    locked: true,
  }))
  if (completed.some((s) => s.leg_fare_status == null)) {
    const legacy = await quoteLegs(pickup, completed)
    lockedLegs = legacy.map((l, i) => ({ ...toQuotedLeg(l, completed[i].id), locked: true }))
  }

  const origin: LatLng = anchor ? stopPoint(anchor) ?? pickup : pickup
  const newLegs = (await quoteLegs(origin, body.stops)).map((l, i) => toQuotedLeg(l, body.stops[i].id ?? null))

  const allLegs = [...lockedLegs, ...newLegs]
  const totals = summarize(allLegs.map((l) => ({ distanceKm: l.distance_km, fare: l.fare, status: l.fare_status })))
  const quote: EditQuote = {
    estimated_fare: totals.totalFare,
    fare_status: totals.fareStatus,
    estimated_distance_km: totals.totalDistanceKm,
    legs: allLegs,
  }
  const current = {
    estimated_fare: trip.estimated_fare == null ? null : Number(trip.estimated_fare),
    fare_status: (trip.fare_status ?? 'PRICED') as FareStatus,
    edit_version: trip.edit_version as number,
  }

  if (body.dry_run) return { kind: 'trip', id: tripId, dry_run: true, current, quote }

  const { data: rpc, error: rpcErr } = await db.rpc('apply_trip_edit', {
    p_kind: 'trip',
    p_id: tripId,
    p_expected_version: body.expected_version,
    p_actor: userId,
    p_pickup: null,
    p_anchor_stop_id: anchor?.id ?? null,
    p_kept_stop_ids: keptIds,
    p_stops: legsToRpcStops(newLegs),
    p_total_fare: quote.estimated_fare,
    p_fare_status: quote.fare_status,
    p_total_distance: quote.estimated_distance_km,
  })
  if (rpcErr) throw rpcError(rpcErr)

  const r = rpc as { edit_id: string; edit_version: number; free_cancel_until: string | null }

  if (driver?.user_id) {
    notifyDriverOfEdit(driver.user_id as string, tripId, r.edit_id, r.edit_version, current, quote).catch(
      (e) => logger.warn('trip_updated push failed', { tripId, error: e }),
    )
  }

  return {
    kind: 'trip',
    id: tripId,
    dry_run: false,
    current,
    quote,
    applied: { edit_id: r.edit_id, edit_version: r.edit_version, free_cancel_until: r.free_cancel_until },
  }
}

const END_LEG_MIN_METERS = 300

function haversineMeters(a: LatLng, b: LatLng): number {
  const R = 6371000
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

function stopPoint(s: StopRow): LatLng | null {
  if (s.latitude != null && s.longitude != null) return { lat: Number(s.latitude), lng: Number(s.longitude) }
  if (s.completed_latitude != null && s.completed_longitude != null) {
    return { lat: Number(s.completed_latitude), lng: Number(s.completed_longitude) }
  }
  return null
}

function formatFare(fare: number | null, status: FareStatus): string {
  if (status !== 'PRICED' || fare == null) return 'Negotiate'
  return `$${Math.round(fare).toLocaleString('en-US')}`
}

async function notifyDriverOfEdit(
  driverUserId: string,
  tripId: string,
  editId: string,
  editVersion: number,
  before: { estimated_fare: number | null; fare_status: FareStatus },
  after: EditQuote,
) {
  const fareLine =
    before.estimated_fare === after.estimated_fare && before.fare_status === after.fare_status
      ? `Fare unchanged: ${formatFare(after.estimated_fare, after.fare_status)}`
      : `Fare: ${formatFare(before.estimated_fare, before.fare_status)} → ${formatFare(after.estimated_fare, after.fare_status)}`
  await sendNotificationsToUsers([driverUserId], 'Trip updated by rider', `The rider changed the stops. ${fareLine}`, 'driver', {
    trip_id: tripId,
    edit_id: editId,
    edit_version: String(editVersion),
    type: 'trip_updated',
    notification_type: 'trip_updated',
  })
}

// ---------------------------------------------------------------------------
// Final fare at completion
// ---------------------------------------------------------------------------

/**
 * Final fare when a trip completes: sum of completed legs, plus (when stops were
 * skipped) one leg from the last completed stop / pickup to where the trip ended.
 * Returns null when any counted leg is NEGOTIATE.
 */
/**
 * When a trip is ended, pending stops the driver is effectively at (within
 * END_LEG_MIN_METERS of the end point) count as completed, not skipped. This keeps
 * single-destination trips ended with "Complete trip" from being marked skipped.
 * Returns the number of stops completed this way.
 */
export async function completeStopsNearEnd(
  db: Db,
  tripId: string,
  end: LatLng | null,
  completedAt: string,
): Promise<number> {
  if (!end) return 0
  const { data: rows } = await db
    .from('trip_stops')
    .select(STOP_SELECT)
    .eq('trip_id', tripId)
    .eq('status', 'pending')
  const near = ((rows ?? []) as StopRow[]).filter((s) => {
    const p = stopPoint(s)
    return p != null && haversineMeters(p, end) <= END_LEG_MIN_METERS
  })
  if (near.length === 0) return 0
  const { error } = await db
    .from('trip_stops')
    .update({
      status: 'completed',
      completed_at: completedAt,
      completed_latitude: end.lat,
      completed_longitude: end.lng,
    })
    .in('id', near.map((s) => s.id))
    .eq('status', 'pending')
  if (error) {
    logger.warn('completeStopsNearEnd failed', { tripId, error })
    return 0
  }
  return near.length
}

export async function computeFinalFare(
  db: Db,
  tripId: string,
  end: LatLng | null,
): Promise<{ fare: number | null; fareStatus: FareStatus; skippedCount: number }> {
  const { data: trip } = await db
    .from('trips')
    .select('pickup_latitude, pickup_longitude, estimated_fare, fare_status')
    .eq('id', tripId)
    .single()
  const { data: rows } = await db.from('trip_stops').select(STOP_SELECT).eq('trip_id', tripId).order('sequence')
  const stops = (rows ?? []) as StopRow[]
  const pending = stops.filter((s) => s.status === 'pending')
  const completed = stops
    .filter((s) => s.status === 'completed')
    .sort((a, b) => (a.completed_at ?? '').localeCompare(b.completed_at ?? '') || a.sequence - b.sequence)

  const pickup: LatLng = { lat: Number(trip?.pickup_latitude), lng: Number(trip?.pickup_longitude) }

  // Nothing skipped (or no end point to price from): the estimate stands.
  if (pending.length === 0 || !end) {
    const status = (trip?.fare_status ?? 'PRICED') as FareStatus
    return {
      fare: status === 'PRICED' && trip?.estimated_fare != null ? Number(trip.estimated_fare) : null,
      fareStatus: status,
      skippedCount: 0,
    }
  }

  let legs: Array<{ distanceKm: number | null; fare: number | null; status: FareStatus }>
  if (completed.some((s) => s.leg_fare_status == null)) {
    legs = (await quoteLegs(pickup, completed)).map((l) => ({ distanceKm: l.distanceKm, fare: l.fare, status: l.status }))
  } else {
    legs = completed.map((s) => ({
      distanceKm: s.leg_distance_km == null ? null : Number(s.leg_distance_km),
      fare: s.leg_fare == null ? null : Number(s.leg_fare),
      status: s.leg_fare_status as FareStatus,
    }))
  }

  const last = completed.length ? stopPoint(completed[completed.length - 1]) ?? pickup : pickup
  // Ending right at the last completed point: no extra leg (would hit the minimum fare).
  if (end && haversineMeters(last, end) > END_LEG_MIN_METERS) {
    const [endLeg] = await quoteLegs(last, [{ address: 'Trip end', latitude: end.lat, longitude: end.lng }])
    legs.push({ distanceKm: endLeg.distanceKm, fare: endLeg.fare, status: endLeg.status })
  }

  const totals = summarize(legs)
  return { fare: totals.totalFare, fareStatus: totals.fareStatus, skippedCount: pending.length }
}
