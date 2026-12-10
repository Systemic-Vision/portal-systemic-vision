/**
 * Nearby trip dispatch rule (system_config `trip_dispatch`).
 * Spec: links-driver-app/docs/nearby-dispatch.md.
 *
 * Pure: safe to import from client components. The database refuses an
 * invalid row too (trip_dispatch_config_is_valid); keep the limits in step.
 */

export const TRIP_DISPATCH_CONFIG_KEY = 'trip_dispatch'
/** First driver build with the location heartbeat. Only drives the settings preview. */
export const TRIP_DISPATCH_HEARTBEAT_BUILD_KEY = 'trip_dispatch.heartbeat_driver_build'

/** Requests expire this long after creation (set by POST /api/trip-requests). */
export const TRIP_REQUEST_EXPIRY_MINUTES = 10

export type TripDispatchMode = 'nearby' | 'all'

export type TripDispatchConfig = {
  mode: TripDispatchMode
  base_radius_km: number
  step_km: number
  step_interval_seconds: number
  max_radius_km: number
  location_max_age_seconds: number
  accept_grace_pct: number
}

export type TripDispatchNumericField = Exclude<keyof TripDispatchConfig, 'mode'>

export const DEFAULT_TRIP_DISPATCH_CONFIG: TripDispatchConfig = {
  mode: 'all',
  base_radius_km: 3,
  step_km: 2,
  step_interval_seconds: 60,
  max_radius_km: 15,
  location_max_age_seconds: 300,
  accept_grace_pct: 20,
}

export const TRIP_DISPATCH_LIMITS: Record<TripDispatchNumericField, { min: number; max: number }> = {
  base_radius_km: { min: 0.5, max: 100 },
  step_km: { min: 0, max: 50 },
  step_interval_seconds: { min: 30, max: 600 },
  max_radius_km: { min: 0.5, max: 100 },
  location_max_age_seconds: { min: 60, max: 1800 },
  accept_grace_pct: { min: 0, max: 100 },
}

const NUMERIC_FIELDS = Object.keys(TRIP_DISPATCH_LIMITS) as TripDispatchNumericField[]

/** Problems with a config, as sentences; empty when valid. */
export function validateTripDispatchConfig(c: TripDispatchConfig): string[] {
  const problems: string[] = []
  if (c.mode !== 'nearby' && c.mode !== 'all') problems.push('Mode must be nearby or all')
  for (const key of NUMERIC_FIELDS) {
    const v = c[key]
    const { min, max } = TRIP_DISPATCH_LIMITS[key]
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      problems.push(`${FIELD_LABELS[key]} must be a number`)
    } else if (v < min || v > max) {
      problems.push(`${FIELD_LABELS[key]} must be between ${min} and ${max}`)
    }
  }
  if (Number.isFinite(c.max_radius_km) && Number.isFinite(c.base_radius_km) && c.max_radius_km < c.base_radius_km) {
    problems.push('Maximum radius must be at least the starting radius')
  }
  return problems
}

export const FIELD_LABELS: Record<TripDispatchNumericField, string> = {
  base_radius_km: 'Starting radius',
  step_km: 'Grow by',
  step_interval_seconds: 'Grow every',
  max_radius_km: 'Maximum radius',
  location_max_age_seconds: 'Driver location must be newer than',
  accept_grace_pct: 'Accept margin',
}

/** The stored rule, or null when missing or invalid. */
export function parseTripDispatchConfig(value: unknown): TripDispatchConfig | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const config = {
    mode: v.mode,
    base_radius_km: v.base_radius_km,
    step_km: v.step_km,
    step_interval_seconds: v.step_interval_seconds,
    max_radius_km: v.max_radius_km,
    location_max_age_seconds: v.location_max_age_seconds,
    accept_grace_pct: v.accept_grace_pct,
  } as TripDispatchConfig
  return validateTripDispatchConfig(config).length === 0 ? config : null
}

/** Radius (km) of a nearby-mode request `elapsedSeconds` after creation. Mirrors trip_request_radius_km. */
export function radiusAt(c: TripDispatchConfig, elapsedSeconds: number): number {
  const steps = Math.floor(Math.max(elapsedSeconds, 0) / c.step_interval_seconds)
  return Math.min(c.base_radius_km + steps * c.step_km, c.max_radius_km)
}

/** Seconds until the radius reaches its maximum; 0 when it starts there, null when it never does. */
export function secondsToMaxRadius(c: TripDispatchConfig): number | null {
  if (c.max_radius_km <= c.base_radius_km) return 0
  if (c.step_km <= 0) return null
  return Math.ceil((c.max_radius_km - c.base_radius_km) / c.step_km) * c.step_interval_seconds
}

const km = (v: number) => `${Number(v.toFixed(2))} km`
const minutes = (s: number) => {
  const m = s / 60
  return Number.isInteger(m) ? `${m} min` : `${Number(m.toFixed(1))} min`
}

/** One-line summary of how the radius grows, e.g. "Starts at 3 km and reaches 15 km after 6 min." */
export function describeRadiusTimeline(c: TripDispatchConfig): string {
  const toMax = secondsToMaxRadius(c)
  if (toMax === 0) return `Stays at ${km(c.base_radius_km)}.`
  if (toMax === null) return `Stays at ${km(c.base_radius_km)} (no growth).`
  return `Starts at ${km(c.base_radius_km)}, grows ${km(c.step_km)} every ${minutes(c.step_interval_seconds)}, and reaches ${km(c.max_radius_km)} after ${minutes(toMax)}.`
}

/** True when requests expire before the radius reaches its maximum. */
export function expiresBeforeMaxRadius(c: TripDispatchConfig): boolean {
  const toMax = secondsToMaxRadius(c)
  return toMax !== null && toMax > TRIP_REQUEST_EXPIRY_MINUTES * 60
}
