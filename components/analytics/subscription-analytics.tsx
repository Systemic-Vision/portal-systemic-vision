'use client'

import { useQuery } from '@tanstack/react-query'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { formatGuyana } from '@/lib/guyana-time'
import { effectiveSubscriptionStatus, RENEWAL_GRACE_DAYS } from '@/lib/subscriptions/effective-status'
import type { AnalyticsDateRange } from '@/types/analytics-date-range'
import { ChartWrapper } from './chart-wrapper'
import { formatCurrency } from '@/lib/format'
import { LineChart, toLineSeries } from './charts/line-chart'
import { CHART_COLORS } from './chart-theme'
import { CreditCard, TrendingUp, AlertCircle } from 'lucide-react'
import { MetricCard } from '@/components/dashboard/metric-card'

interface SubscriptionAnalyticsProps {
  dateRange: AnalyticsDateRange
}

type SubscriptionRow = {
  id: string
  user_id: string | null
  created_at: string
  start_date: string
  end_date: string
  status: string
  amount: number
}

const DAY_MS = 24 * 60 * 60 * 1000

// Churn needs subscriptions outside the date range (a renewal can be created
// after the range ends, and a sub ending in range may have been created long
// before it), so load the whole table and filter client-side.
async function fetchSubscriptionAnalytics() {
  const supabase = createClient()
  const subscriptions = await fetchAllRows<SubscriptionRow>(() =>
    supabase
      .from('subscriptions')
      .select('id, user_id, created_at, start_date, end_date, status, amount')
      .eq('user_role', 'driver')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
  )
  return { subscriptions }
}

/**
 * Churn = users whose subscription ended in the range and who did not start a
 * new one within RENEWAL_GRACE_DAYS, ÷ users whose subscription ended in the
 * range. Per user, using each user's last subscription to end in the range.
 * Ends still inside the grace window are left out until it closes.
 */
function computeChurn(subs: SubscriptionRow[], rangeStart: number | null, rangeEnd: number, now: number) {
  const graceMs = RENEWAL_GRACE_DAYS * DAY_MS
  const byUser = new Map<string, SubscriptionRow[]>()
  for (const s of subs) {
    if (!s.user_id) continue
    const list = byUser.get(s.user_id) ?? []
    list.push(s)
    byUser.set(s.user_id, list)
  }

  let ended = 0
  let churned = 0
  let pending = 0
  byUser.forEach(list => {
    const endsInRange = list.filter(s => {
      const end = new Date(s.end_date).getTime()
      return end <= Math.min(rangeEnd, now) && (rangeStart === null || end >= rangeStart)
    })
    if (endsInRange.length === 0) return
    const last = endsInRange.reduce((a, b) =>
      new Date(b.end_date).getTime() > new Date(a.end_date).getTime() ? b : a
    )
    const lastEnd = new Date(last.end_date).getTime()
    const renewed = list.some(s => {
      if (s.id === last.id || s.status === 'cancelled') return false
      const start = new Date(s.start_date).getTime()
      return start > new Date(last.start_date).getTime() && start <= lastEnd + graceMs
    })
    if (renewed) {
      ended++
    } else if (lastEnd + graceMs > now) {
      pending++
    } else {
      ended++
      churned++
    }
  })

  return { ended, churned, pending }
}

export function SubscriptionAnalytics({ dateRange }: SubscriptionAnalyticsProps) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['subscription-analytics'],
    queryFn: fetchSubscriptionAnalytics,
  })

  const now = Date.now()
  const rangeStart = dateRange.start ? dateRange.start.getTime() : null
  const rangeEnd = dateRange.end.getTime()

  const all = (data?.subscriptions ?? []).map(s => ({
    ...s,
    effectiveStatus: effectiveSubscriptionStatus(s.status, s.end_date, now),
  }))

  const createdInRange = all.filter(s => {
    const t = new Date(s.created_at).getTime()
    return t <= rangeEnd && (rangeStart === null || t >= rangeStart)
  })

  // Subscription trends (bucketed by Guyana calendar day of creation)
  const subscriptionTrends: Record<string, { day: string; date: string; new: number; active: number; expired: number }> = {}
  createdInRange.forEach(sub => {
    const day = formatGuyana(sub.created_at, 'yyyy-MM-dd')
    if (!subscriptionTrends[day]) {
      subscriptionTrends[day] = { day, date: formatGuyana(sub.created_at, 'MMM d'), new: 0, active: 0, expired: 0 }
    }
    subscriptionTrends[day].new++
    if (sub.effectiveStatus === 'active') subscriptionTrends[day].active++
    if (sub.effectiveStatus === 'expired' || sub.effectiveStatus === 'cancelled') subscriptionTrends[day].expired++
  })

  const subscriptionTrendsChart = Object.values(subscriptionTrends).sort((a, b) => a.day.localeCompare(b.day))

  // Current state: not limited by the date range
  const active = all.filter(s => s.effectiveStatus === 'active')
  const activeSubscriptions = active.length
  const expiringSoon = active.filter(s => {
    const daysUntilExpiry = (new Date(s.end_date).getTime() - now) / DAY_MS
    return daysUntilExpiry <= 7
  }).length
  const avgSubscriptionValue =
    activeSubscriptions > 0 ? active.reduce((sum, s) => sum + s.amount, 0) / activeSubscriptions : 0

  const churn = computeChurn(data?.subscriptions ?? [], rangeStart, rangeEnd, now)
  const churnRate = churn.ended > 0 ? ((churn.churned / churn.ended) * 100).toFixed(1) : '0'
  const churnDescription =
    `${churn.churned} of ${churn.ended} ended without renewing within ${RENEWAL_GRACE_DAYS} days` +
    (churn.pending > 0 ? ` · ${churn.pending} still in grace period` : '')

  return (
    <div className="space-y-6">
      <h2 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
        <CreditCard className="h-6 w-6" />
        Subscription Analytics
      </h2>

      {/* Metrics */}
      <div className="grid grid-cols-1 gap-4 lg:gap-6 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          title="Active Subscriptions"
          value={activeSubscriptions}
          description="Right now"
          icon={CreditCard}
          color="green"
        />
        <MetricCard
          title="Expiring Soon"
          value={expiringSoon}
          description="Active, ending within 7 days"
          icon={AlertCircle}
          color="yellow"
        />
        <MetricCard
          title="Churn Rate"
          value={`${churnRate}%`}
          description={churnDescription}
          icon={TrendingUp}
          color="red"
        />
        <MetricCard
          title="Avg Subscription Value"
          value={formatCurrency(avgSubscriptionValue)}
          description="Across active subscriptions"
          icon={CreditCard}
          color="blue"
        />
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 gap-4 lg:gap-6">
        <ChartWrapper
          title="Subscription Trends"
          description="Subscriptions created per day, split by whether they are still active or have since expired"
          isLoading={isLoading}
          isError={isError}
          isEmpty={subscriptionTrendsChart.length === 0}
        >
          <LineChart
            series={toLineSeries(subscriptionTrendsChart as Record<string, unknown>[], [
              { id: 'New', key: 'new', color: CHART_COLORS.info },
              { id: 'Active', key: 'active', color: CHART_COLORS.success },
              { id: 'Expired', key: 'expired', color: CHART_COLORS.danger },
            ])}
          />
        </ChartWrapper>
      </div>
    </div>
  )
}
