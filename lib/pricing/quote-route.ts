/**
 * Server-side multi-stop fare quoting.
 *
 * Fares are the SUM OF PER-LEG prices: pickup -> stop1 -> stop2 -> ... Each leg is
 * priced by the `cost-estimates` edge function (unchanged, single dropoff), so the
 * pricing formula lives in exactly one place.
 *
 * If any leg cannot be priced (edge function returns NEGOTIATE), the whole route is
 * NEGOTIATE and the total is null.
 */
import { logger } from '@/lib/logger'

export type FareStatus = 'PRICED' | 'NEGOTIATE'

export type LatLng = { lat: number; lng: number }

export type QuoteStopInput = {
  address: string
  latitude?: number | null
  longitude?: number | null
}

export type LegQuote = {
  /** Destination stop of this leg (as given) */
  address: string
  latitude: number | null
  longitude: number | null
  distanceKm: number | null
  fare: number | null
  status: FareStatus
}

export type RouteQuote = {
  legs: LegQuote[]
  /** Sum of leg distances that could be measured */
  totalDistanceKm: number
  /** Sum of priced legs; null when fareStatus is NEGOTIATE */
  totalFare: number | null
  fareStatus: FareStatus
}

type EdgeFareResponse = {
  dropoff?: { lat?: number | null; lng?: number | null }
  distanceKm?: number | null
  fare?: { status?: string; total?: number | null }
}

const LEG_TIMEOUT_MS = 15_000

function edgeFunctionUrl(): string {
  const base = process.env.COST_ESTIMATES_SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
  if (!base) throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL for cost-estimates')
  return `${base.replace(/\/$/, '')}/functions/v1/cost-estimates`
}

function edgeFunctionKey(): string {
  const key = process.env.COST_ESTIMATES_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!key) throw new Error('Missing NEXT_PUBLIC_SUPABASE_ANON_KEY for cost-estimates')
  return key
}

function hasCoords(s: QuoteStopInput): s is QuoteStopInput & { latitude: number; longitude: number } {
  return typeof s.latitude === 'number' && typeof s.longitude === 'number'
}

/** Price a single leg via the edge function. Network/5xx errors throw. */
export async function quoteLeg(origin: LatLng, stop: QuoteStopInput): Promise<{
  leg: LegQuote
  resolved: LatLng | null
}> {
  const body: Record<string, unknown> = {
    pickup: { lat: origin.lat, lng: origin.lng },
    dropoff: stop.address,
  }
  if (hasCoords(stop)) {
    // With coordinates the edge function skips text resolution for distance.
    body.dropOffLat = stop.latitude
    body.dropOffLng = stop.longitude
  }

  const key = edgeFunctionKey()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LEG_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(edgeFunctionUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
        apikey: key,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
      cache: 'no-store',
    })
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    logger.error('cost-estimates leg failed', undefined, { status: res.status, body: text.slice(0, 300) })
    throw new Error(`Fare service unavailable (${res.status})`)
  }

  const data = (await res.json()) as EdgeFareResponse
  const priced = data.fare?.status === 'PRICED' && typeof data.fare.total === 'number'
  const resolvedLat = hasCoords(stop) ? stop.latitude : data.dropoff?.lat ?? null
  const resolvedLng = hasCoords(stop) ? stop.longitude : data.dropoff?.lng ?? null

  return {
    leg: {
      address: stop.address,
      latitude: stop.latitude ?? null,
      longitude: stop.longitude ?? null,
      distanceKm: typeof data.distanceKm === 'number' ? data.distanceKm : null,
      fare: priced ? (data.fare!.total as number) : null,
      status: priced ? 'PRICED' : 'NEGOTIATE',
    },
    resolved:
      typeof resolvedLat === 'number' && typeof resolvedLng === 'number'
        ? { lat: resolvedLat, lng: resolvedLng }
        : null,
  }
}

/**
 * Quote origin -> stops[0] -> stops[1] -> ...
 * Legs run in parallel when every stop has coordinates; otherwise sequentially so a
 * stop without coordinates can use the location the edge function resolved for it.
 */
export async function quoteLegs(origin: LatLng, stops: QuoteStopInput[]): Promise<LegQuote[]> {
  if (stops.length === 0) return []

  if (stops.every(hasCoords)) {
    const origins: LatLng[] = [origin, ...stops.slice(0, -1).map((s) => ({ lat: s.latitude as number, lng: s.longitude as number }))]
    const results = await Promise.all(stops.map((s, i) => quoteLeg(origins[i], s)))
    return results.map((r) => r.leg)
  }

  const legs: LegQuote[] = []
  let current: LatLng | null = origin
  for (const stop of stops) {
    if (!current) {
      // Previous stop could not be located: this leg cannot be measured.
      legs.push({
        address: stop.address,
        latitude: stop.latitude ?? null,
        longitude: stop.longitude ?? null,
        distanceKm: null,
        fare: null,
        status: 'NEGOTIATE',
      })
      current = hasCoords(stop) ? { lat: stop.latitude, lng: stop.longitude } : null
      continue
    }
    const { leg, resolved } = await quoteLeg(current, stop)
    legs.push(leg)
    current = resolved
  }
  return legs
}

/** Combine leg quotes (optionally with already-locked legs) into a route quote. */
export function summarize(legs: Array<Pick<LegQuote, 'distanceKm' | 'fare' | 'status'>>): Omit<RouteQuote, 'legs'> {
  const negotiate = legs.some((l) => l.status !== 'PRICED' || l.fare == null)
  const totalDistanceKm = round2(legs.reduce((sum, l) => sum + (l.distanceKm ?? 0), 0))
  const totalFare = negotiate ? null : round2(legs.reduce((sum, l) => sum + (l.fare ?? 0), 0))
  return { totalDistanceKm, totalFare, fareStatus: negotiate ? 'NEGOTIATE' : 'PRICED' }
}

export async function quoteRoute(origin: LatLng, stops: QuoteStopInput[]): Promise<RouteQuote> {
  const legs = await quoteLegs(origin, stops)
  return { legs, ...summarize(legs) }
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100
}
