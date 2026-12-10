/**
 * Nearby trip dispatch: sends the "new trip request" push to drivers.
 * Spec: links-driver-app/docs/nearby-dispatch.md.
 *
 * Who gets pushed is decided in the database: claim_trip_request_pushes locks
 * the request, logs one trip_request_dispatch_log row per driver (so nobody is
 * pushed twice) and returns the rows to send. This module only builds the
 * message, sends it through the driver Firebase project and records the result.
 * A row left 'pending' (crash, timeout) is re-sent by the cron tick.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createUntypedServiceClient } from '@/lib/trips/edit-trip'
import { sendPushToFcmTokens } from '@/lib/firebase/notifications'
import { logger } from '@/lib/logger'

type Db = SupabaseClient

/** Same title the rider app used when it broadcast new requests itself. */
const NEW_TRIP_REQUEST_TITLE = 'New trip request'
const BODY_MAX_CHARS = 500

type ClaimedPush = {
  log_id: string
  trip_request_id: string
  driver_id: string
  driver_user_id: string
  fcm_token: string
  reason: 'created' | 'expanded' | 'pickup_changed'
  radius_km: number | null
  driver_distance_km: number | null
}

type RequestForPush = {
  id: string
  rider_id: string | null
  pickup_address: string
  pickup_latitude: number
  pickup_longitude: number
  destination_address: string | null
  destination_latitude: number | null
  destination_longitude: number | null
  trip_type: string
  passenger_count: number | null
  status: string
  expires_at: string | null
  trip_stops: { sequence: number; address: string }[] | null
}

export type DispatchSummary = {
  requests: number
  claimed: number
  sent: number
  failed: number
  invalidTokens: number
}

const emptySummary = (): DispatchSummary => ({ requests: 0, claimed: 0, sent: 0, failed: 0, invalidTokens: 0 })

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return max <= 1 ? '…' : `${text.slice(0, max - 1)}…`
}

/** Title, body and data keys of the push; matches what installed driver builds handle. */
export function buildNewTripRequestPush(req: RequestForPush, now = Date.now()) {
  const stops = [...(req.trip_stops ?? [])].sort((a, b) => a.sequence - b.sequence)
  const pickup = req.pickup_address.trim()
  const dest =
    stops.length > 1
      ? `${stops[0].address.trim()} (+${stops.length - 1} more)`
      : (req.destination_address ?? stops[0]?.address ?? '').trim()
  let body = dest ? `${pickup} → ${dest}` : pickup
  if (req.expires_at) {
    const mins = Math.floor((Date.parse(req.expires_at) - now) / 60_000)
    if (mins >= 0) body = `${body} · Expires in ${mins}m`
  }

  const data: Record<string, string> = {
    trip_request_id: req.id,
    rider_id: req.rider_id ?? '',
    pickup_address: req.pickup_address,
    destination_address: req.destination_address ?? '',
    stop_count: String(stops.length || (req.destination_address ? 1 : 0)),
    pickup_latitude: String(req.pickup_latitude),
    pickup_longitude: String(req.pickup_longitude),
    trip_type: req.trip_type,
    passenger_count: String(req.passenger_count ?? 1),
    status: req.status,
    expires_at: req.expires_at ?? '',
    type: 'new_trip_request',
    notification_type: 'new_trip_request',
  }
  if (req.destination_latitude != null) data.destination_latitude = String(req.destination_latitude)
  if (req.destination_longitude != null) data.destination_longitude = String(req.destination_longitude)

  return { title: NEW_TRIP_REQUEST_TITLE, body: truncate(body, BODY_MAX_CHARS), data }
}

async function loadRequests(db: Db, ids: string[]): Promise<Map<string, RequestForPush>> {
  const { data, error } = await db
    .from('trip_requests')
    .select(
      'id, rider_id, pickup_address, pickup_latitude, pickup_longitude, destination_address, destination_latitude, destination_longitude, trip_type, passenger_count, status, expires_at, trip_stops(sequence, address)',
    )
    .in('id', ids)
  if (error) throw error
  return new Map(((data ?? []) as RequestForPush[]).map((r) => [r.id, r]))
}

async function markLog(db: Db, ids: string[], patch: Record<string, unknown>) {
  if (ids.length === 0) return
  const { error } = await db.from('trip_request_dispatch_log').update(patch).in('id', ids)
  if (error) logger.error('Dispatch log update failed', error, { count: ids.length, patch })
}

/** Sends claimed pushes, one multicast per request, and records each result. */
async function sendClaimed(db: Db, rows: ClaimedPush[]): Promise<DispatchSummary> {
  const summary = emptySummary()
  if (rows.length === 0) return summary

  const byRequest = new Map<string, ClaimedPush[]>()
  for (const row of rows) {
    const list = byRequest.get(row.trip_request_id) ?? []
    list.push(row)
    byRequest.set(row.trip_request_id, list)
  }
  summary.requests = byRequest.size
  summary.claimed = rows.length

  const requests = await loadRequests(db, [...byRequest.keys()])

  for (const [requestId, group] of byRequest) {
    const req = requests.get(requestId)
    if (!req) {
      await markLog(db, group.map((r) => r.log_id), { result: 'failed', error: 'request not found' })
      summary.failed += group.length
      continue
    }
    const { title, body, data } = buildNewTripRequestPush(req)
    const tokens = group.map((r) => r.fcm_token)

    let result: Awaited<ReturnType<typeof sendPushToFcmTokens>>
    try {
      result = await sendPushToFcmTokens(tokens, title, body, 'driver', data)
    } catch (error) {
      // Leave the rows 'pending': the cron tick retries them.
      logger.error('Dispatch push send failed', error, { requestId, count: tokens.length })
      continue
    }

    const errorByToken = new Map(result.errors.map((e) => [e.token, e.error]))
    const invalid = new Set(result.invalidTokens)
    const sentIds: string[] = []
    const invalidRows: ClaimedPush[] = []
    const failedRows: { row: ClaimedPush; error: string }[] = []
    for (const row of group) {
      if (invalid.has(row.fcm_token)) invalidRows.push(row)
      else if (errorByToken.has(row.fcm_token)) failedRows.push({ row, error: errorByToken.get(row.fcm_token)! })
      else sentIds.push(row.log_id)
    }

    const sentAt = new Date().toISOString()
    await markLog(db, sentIds, { result: 'sent', sent_at: sentAt, error: null })
    await markLog(db, invalidRows.map((r) => r.log_id), { result: 'invalid_token', error: 'FCM token not registered' })
    for (const { row, error } of failedRows) {
      await markLog(db, [row.log_id], { result: 'failed', error: truncate(error, 500) })
    }

    if (invalidRows.length > 0) {
      const { error } = await db
        .from('users')
        .update({ fcm_token: null })
        .in('id', invalidRows.map((r) => r.driver_user_id))
      if (error) logger.error('Failed to clear invalid driver FCM tokens', error)
    }

    summary.sent += sentIds.length
    summary.failed += failedRows.length
    summary.invalidTokens += invalidRows.length

    const reasons = [...new Set(group.map((r) => r.reason))].join(',')
    const { error: logError } = await db.from('message_logs').insert({
      channel: 'push',
      title,
      message: body,
      status: sentIds.length > 0 ? 'sent' : 'failed',
      sent_by_user_id: null,
      notification_type: 'new_trip_request',
      audience: 'driver',
      metadata: {
        trip_request_id: requestId,
        reason: reasons,
        radius_km: group[0].radius_km,
        requested_count: group.length,
        success_count: sentIds.length,
        failure_count: failedRows.length,
        invalid_tokens_removed: invalidRows.length,
      },
    })
    if (logError) logger.warn('message_logs insert failed after dispatch push', { error: logError, requestId })

    logger.info('Trip request dispatch push sent', {
      requestId,
      reasons,
      radiusKm: group[0].radius_km,
      requested: group.length,
      sent: sentIds.length,
      failed: failedRows.length,
      invalid: invalidRows.length,
    })
  }

  return summary
}

function addSummary(a: DispatchSummary, b: DispatchSummary): DispatchSummary {
  return {
    requests: a.requests + b.requests,
    claimed: a.claimed + b.claimed,
    sent: a.sent + b.sent,
    failed: a.failed + b.failed,
    invalidTokens: a.invalidTokens + b.invalidTokens,
  }
}

/**
 * Claims and sends the pushes now due: for one request (right after it is
 * created) or for every open request (cron tick: expansion rings, pickup moves,
 * creation pushes that never ran).
 */
export async function dispatchTripRequests(requestId?: string, db: Db = createUntypedServiceClient()): Promise<DispatchSummary> {
  const { data, error } = await db.rpc('claim_trip_request_pushes', { p_request_id: requestId ?? null })
  if (error) throw error
  return sendClaimed(db, (data ?? []) as ClaimedPush[])
}

/** Re-sends pushes left 'pending' for more than 30 s (gives up after 3 attempts). */
export async function retryPendingDispatchPushes(db: Db = createUntypedServiceClient()): Promise<DispatchSummary> {
  const { data, error } = await db.rpc('claim_pending_dispatch_retries')
  if (error) throw error
  return sendClaimed(db, (data ?? []) as ClaimedPush[])
}

/** One full cron tick. */
export async function runDispatchTick(db: Db = createUntypedServiceClient()) {
  const due = await dispatchTripRequests(undefined, db)
  const retried = await retryPendingDispatchPushes(db)
  return { due, retried, total: addSummary(due, retried) }
}

export type CreationDispatchResult = {
  dispatchMode: 'nearby' | 'all'
  /** null when the creation push did not finish in time (the tick will finish it). */
  nearbyDriversAvailable: boolean | null
}

/**
 * Creation push for a new request, bounded by [timeoutMs]. Never throws: a
 * failure or timeout is logged and the cron tick picks the request up.
 */
export async function dispatchNewTripRequest(
  requestId: string,
  dispatchMode: 'nearby' | 'all',
  timeoutMs = 5000,
): Promise<CreationDispatchResult> {
  const db = createUntypedServiceClient()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
    })
    const outcome = await Promise.race([dispatchTripRequests(requestId, db), timedOut])
    if (outcome === 'timeout') {
      logger.warn('Creation dispatch timed out; the cron tick will finish it', { requestId, timeoutMs })
    }
  } catch (error) {
    logger.error('Creation dispatch failed; the cron tick will retry', error, { requestId })
  } finally {
    if (timer) clearTimeout(timer)
  }

  const { data, error } = await db
    .from('trip_request_dispatch_state')
    .select('initial_eligible_count')
    .eq('trip_request_id', requestId)
    .maybeSingle()
  if (error) logger.warn('Dispatch state read failed', { error, requestId })
  const count = (data as { initial_eligible_count: number | null } | null)?.initial_eligible_count
  return {
    dispatchMode,
    nearbyDriversAvailable: typeof count === 'number' ? count > 0 : null,
  }
}
