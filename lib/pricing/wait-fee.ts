/**
 * Wait time charges (spec: links-driver-app/docs/wait-time.md).
 *
 * Pure and dependency-free: used by the API on trip completion and by the
 * admin settings preview calculator.
 *
 *   billable = min(max(0, total - grace), cap)     (whole minutes)
 *   blocks   = floor(billable / block_minutes)     (completed blocks only)
 *   fee      = blocks * block_price                (not rounded)
 *
 * Waits on a trip are summed first; grace is taken off once per trip.
 */

export type WaitTimeConfig = {
  enabled: boolean
  /** Length of one billing block, minutes (>= 1) */
  block_minutes: number
  /** Price of one completed block, GYD (>= 0) */
  block_price: number
  /** Free minutes, taken off once per trip (>= 0) */
  grace_minutes: number
  /** Most billable minutes on one trip (>= block_minutes) */
  max_billable_minutes: number
  /** How close to pickup (metres) the driver must be to start a pickup wait */
  pickup_radius_m: number
  /** When the driver's "still waiting?" reminder fires, minutes */
  reminder_after_minutes: number
}

export const DEFAULT_WAIT_TIME_CONFIG: WaitTimeConfig = {
  enabled: false,
  block_minutes: 10,
  block_price: 100,
  grace_minutes: 3,
  max_billable_minutes: 60,
  pickup_radius_m: 100,
  reminder_after_minutes: 15,
}

export type WaitFee = {
  /** Total waited, whole minutes (rounded down) */
  totalMinutes: number
  billableMinutes: number
  blocks: number
  fee: number
  /** True when the cap limited billable minutes */
  capped: boolean
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** Returns a list of problems; empty when the config is valid. */
export function validateWaitTimeConfig(c: Partial<WaitTimeConfig>): string[] {
  const errors: string[] = []
  if (typeof c.enabled !== 'boolean') errors.push('enabled must be true or false')
  if (!isInt(c.block_minutes) || c.block_minutes < 1) errors.push('Block length must be a whole number of minutes, at least 1')
  if (!isNum(c.block_price) || c.block_price < 0) errors.push('Block price must be 0 or more')
  if (!isInt(c.grace_minutes) || c.grace_minutes < 0) errors.push('Grace must be a whole number of minutes, 0 or more')
  if (!isInt(c.max_billable_minutes) || (isInt(c.block_minutes) && c.max_billable_minutes < c.block_minutes)) {
    errors.push('Cap must be a whole number of minutes, at least one block')
  }
  if (!isInt(c.pickup_radius_m) || c.pickup_radius_m < 1) errors.push('Pickup radius must be a whole number of metres, at least 1')
  if (!isInt(c.reminder_after_minutes) || c.reminder_after_minutes < 1) {
    errors.push('Reminder must be a whole number of minutes, at least 1')
  }
  return errors
}

/**
 * Reads a stored config (system_config.wait_time or trips.wait_config).
 * Returns null when it is missing or invalid.
 */
export function parseWaitTimeConfig(value: unknown): WaitTimeConfig | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const c = {
    enabled: v.enabled,
    block_minutes: v.block_minutes,
    block_price: v.block_price,
    grace_minutes: v.grace_minutes,
    max_billable_minutes: v.max_billable_minutes,
    pickup_radius_m: v.pickup_radius_m,
    reminder_after_minutes: v.reminder_after_minutes,
  } as Partial<WaitTimeConfig>
  return validateWaitTimeConfig(c).length === 0 ? (c as WaitTimeConfig) : null
}

/** Charge for a total number of waited minutes (all waits on the trip summed). */
export function computeWaitFee(totalMinutes: number, config: WaitTimeConfig): WaitFee {
  const total = Math.max(0, Math.floor(totalMinutes))
  const overGrace = Math.max(0, total - config.grace_minutes)
  const billable = Math.min(overGrace, config.max_billable_minutes)
  const blocks = Math.floor(billable / config.block_minutes)
  return {
    totalMinutes: total,
    billableMinutes: billable,
    blocks,
    fee: blocks * config.block_price,
    capped: overGrace > config.max_billable_minutes,
  }
}

export type WaitInterval = { started_at: string; ended_at: string | null }

/**
 * Total waited minutes (rounded down) across waits. A running wait counts up
 * to `now`. Seconds are summed before rounding, so 7m40s + 8m30s = 16 min.
 */
export function sumWaitMinutes(waits: WaitInterval[], now: Date = new Date()): number {
  let ms = 0
  for (const w of waits) {
    const start = Date.parse(w.started_at)
    const end = w.ended_at ? Date.parse(w.ended_at) : now.getTime()
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) ms += end - start
  }
  return Math.floor(ms / 60_000)
}

/** The rule as the rider reads it, e.g. "First 3 min free, then $100 for every full 10 min." */
export function describeWaitTimeRule(c: WaitTimeConfig): string {
  const price = `$${c.block_price.toLocaleString('en-US')}`
  const rate = `${price} for every full ${c.block_minutes} min`
  return c.grace_minutes > 0 ? `First ${c.grace_minutes} min free, then ${rate}.` : `${rate[0].toUpperCase()}${rate.slice(1)}.`
}
