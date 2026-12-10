import { timingSafeEqual } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { handleApiError } from '@/lib/errors'
import { logger } from '@/lib/logger'
import { runDispatchTick } from '@/lib/trips/dispatch'

/**
 * POST /api/internal/dispatch/tick
 *
 * Called every minute by the pg_cron job `trip-dispatch-tick` (through pg_net)
 * when a trip request is due a push: an expansion ring, a pickup move, a
 * creation push that never ran, or a push left pending. Not for apps.
 *
 * Auth: header `x-dispatch-secret` must equal env DISPATCH_CRON_SECRET (the
 * same value as the Vault secret `trip_dispatch_cron_secret`).
 */
export const dynamic = 'force-dynamic'

function secretMatches(given: string | null, expected: string): boolean {
  if (!given) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function POST(request: NextRequest) {
  const expected = process.env.DISPATCH_CRON_SECRET
  if (!expected) {
    logger.error('DISPATCH_CRON_SECRET is not set; refusing dispatch tick')
    return NextResponse.json({ error: 'Not configured' }, { status: 503 })
  }
  if (!secretMatches(request.headers.get('x-dispatch-secret'), expected)) {
    logger.warn('Dispatch tick rejected: bad or missing secret')
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const result = await runDispatchTick()
    if (result.total.claimed > 0) {
      logger.info('Dispatch tick completed', result)
    }
    return NextResponse.json({ ok: true, ...result }, { status: 200 })
  } catch (error) {
    logger.error('Dispatch tick failed', error)
    const { response, statusCode } = handleApiError(error)
    return NextResponse.json(response, { status: statusCode })
  }
}
