import type { SubscriptionStatus } from '@/types/database'

/**
 * Subscription status as of `now`, treating an `active`/`trial` row whose end
 * date has passed as `expired`.
 *
 * The hourly `expire-lapsed-subscriptions` pg_cron job writes the same rule to
 * the database, but it runs once an hour (and only once its migration is
 * applied), so analytics should not trust the stored status on its own.
 * Mirrors `public.expire_lapsed_subscriptions()`; keep the two in sync.
 */
export function effectiveSubscriptionStatus(
  status: SubscriptionStatus | string,
  endDate: string | null | undefined,
  now: number = Date.now()
): SubscriptionStatus | string {
  if ((status === 'active' || status === 'trial') && endDate && new Date(endDate).getTime() <= now) {
    return 'expired'
  }
  return status
}

/** Rider trials may have only `trial_end_date`; fall back to it, as the SQL job does. */
export function effectiveRiderSubscriptionStatus(
  rider: {
    subscription_status: SubscriptionStatus | string
    subscription_end_date: string | null
    trial_end_date: string | null
  },
  now: number = Date.now()
): SubscriptionStatus | string {
  const endDate =
    rider.subscription_status === 'trial' && !rider.subscription_end_date
      ? rider.trial_end_date
      : rider.subscription_end_date
  return effectiveSubscriptionStatus(rider.subscription_status, endDate, now)
}

/** Days after a subscription ends within which a new one from the same user counts as a renewal. */
export const RENEWAL_GRACE_DAYS = 7
