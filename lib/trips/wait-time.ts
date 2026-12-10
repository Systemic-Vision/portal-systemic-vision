/**
 * Server helpers for wait time charges (spec: links-driver-app/docs/wait-time.md).
 * The charge itself is worked out by the pure functions in lib/pricing/wait-fee.ts.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { logger } from '@/lib/logger'
import {
  computeWaitFee,
  parseWaitTimeConfig,
  sumWaitMinutes,
  type WaitFee,
  type WaitTimeConfig,
} from '@/lib/pricing/wait-fee'

type Db = SupabaseClient

export const WAIT_TIME_CONFIG_KEY = 'wait_time'

export type TripWaitRow = {
  id: string
  trip_id: string
  phase: 'pickup' | 'en_route'
  started_at: string
  ended_at: string | null
  client_started_at: string | null
  client_ended_at: string | null
  start_latitude: number | null
  start_longitude: number | null
  end_latitude: number | null
  end_longitude: number | null
  end_reason: 'driver' | 'status_change' | 'trip_completed' | null
  queued_offline: boolean
  created_at: string
}

/** Live rule from system_config; null when missing or invalid. */
export async function getWaitTimeConfig(db: Db): Promise<WaitTimeConfig | null> {
  const { data, error } = await db
    .from('system_config')
    .select('value')
    .eq('key', WAIT_TIME_CONFIG_KEY)
    .maybeSingle()
  if (error) {
    logger.warn('wait_time config read failed', { error })
    return null
  }
  return parseWaitTimeConfig(data?.value)
}

/** Great-circle distance in metres. */
export function distanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

/** Ends any running wait on the trip at `at` (clamped by the database). */
export async function closeTripWaits(
  db: Db,
  tripId: string,
  reason: 'status_change' | 'trip_completed',
  at: string,
): Promise<void> {
  const { error } = await db.rpc('close_trip_waits', { p_trip_id: tripId, p_reason: reason, p_at: at })
  if (error) throw error
}

export type TripWaitSettlement = WaitFee & { config: WaitTimeConfig }

/**
 * On completion: ends any running wait at `completedAt`, then works out the
 * charge from all the trip's waits and the rule copied onto the trip.
 * Returns null when the trip has no wait_config (feature off at creation).
 */
export async function settleTripWaits(db: Db, tripId: string, completedAt: string): Promise<TripWaitSettlement | null> {
  const { data: trip, error: tripError } = await db.from('trips').select('wait_config').eq('id', tripId).maybeSingle()
  if (tripError) throw tripError
  const config = parseWaitTimeConfig(trip?.wait_config)
  if (!config) return null

  await closeTripWaits(db, tripId, 'trip_completed', completedAt)

  const { data: waits, error } = await db
    .from('trip_waits')
    .select('started_at, ended_at')
    .eq('trip_id', tripId)
  if (error) throw error

  const fee = computeWaitFee(sumWaitMinutes(waits ?? []), config)
  return { ...fee, config }
}

/** Maps the database's stable error codes (raised as the message) to HTTP. */
export function waitRpcErrorCode(error: unknown): string | null {
  const message = (error as { message?: string } | null)?.message ?? ''
  const codes = ['NOT_FOUND', 'NOT_DRIVER', 'WAIT_DISABLED', 'TRIP_CLOSED', 'WAIT_RUNNING']
  return codes.find((c) => message.includes(c)) ?? null
}
