'use client'

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, DollarSign, Timer, Percent } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { formatGuyana } from '@/lib/guyana-time'
import { formatCurrency } from '@/lib/format'
import { embeddedOne } from '@/lib/stats'
import type { AnalyticsDateRange } from '@/types/analytics-date-range'
import { ChartWrapper } from './chart-wrapper'
import { BarChart } from './charts/bar-chart'
import { CHART_COLORS } from './chart-theme'
import { MetricCard } from '@/components/dashboard/metric-card'

/** A driver is flagged at this multiple of the all-driver average… */
const FLAG_MULTIPLE = 2
/** …once they have at least this many trips with wait time on. */
const FLAG_MIN_TRIPS = 3

type EmbeddedDriver = { id: string; user: { full_name: string | null } | { full_name: string | null }[] | null }

type WaitTripRow = {
  id: string
  completed_at: string
  wait_minutes_total: number | null
  wait_fee: number | null
  driver: EmbeddedDriver | EmbeddedDriver[] | null
}

type DriverWaitStats = {
  driverId: string
  name: string
  trips: number
  chargedTrips: number
  minutes: number
  revenue: number
  avgMinutes: number
  chargedShare: number
  flagged: string[]
}

async function fetchWaitTrips(dateRange: AnalyticsDateRange): Promise<WaitTripRow[]> {
  const supabase = createClient()
  // Untyped: types/database.ts does not cover the wait columns.
  const db = supabase as unknown as ReturnType<typeof import('@supabase/supabase-js').createClient>
  const startDate = dateRange.start?.toISOString()
  const endDate = dateRange.end.toISOString()
  return fetchAllRows<WaitTripRow>(() => {
    let q = db
      .from('trips')
      .select('id, completed_at, wait_minutes_total, wait_fee, driver:driver_id(id, user:user_id(full_name))')
      .eq('status', 'completed')
      .not('wait_config', 'is', null)
      .lte('completed_at', endDate)
      .order('completed_at', { ascending: true })
    if (startDate) q = q.gte('completed_at', startDate)
    return q
  })
}

/**
 * Wait time revenue and per-driver patterns. Only completed trips that had wait
 * time on (trips.wait_config set) are counted. Drivers are flagged when their
 * average wait per trip, or their share of trips with a wait charge, is
 * FLAG_MULTIPLE times the all-driver figure.
 */
export function WaitTimeAnalytics({ dateRange }: { dateRange: AnalyticsDateRange }) {
  const { data: trips = [], isLoading, isError } = useQuery({
    queryKey: ['wait-time-analytics', dateRange.start?.toISOString() ?? null, dateRange.end.toISOString()],
    queryFn: () => fetchWaitTrips(dateRange),
  })

  const derived = useMemo(() => {
    const byDay = new Map<string, number>()
    const byDriver = new Map<string, DriverWaitStats>()
    let revenue = 0
    let minutes = 0
    let charged = 0

    for (const t of trips) {
      const fee = Number(t.wait_fee ?? 0)
      const mins = Number(t.wait_minutes_total ?? 0)
      revenue += fee
      minutes += mins
      if (fee > 0) charged++
      const day = formatGuyana(t.completed_at, 'MMM d')
      byDay.set(day, (byDay.get(day) ?? 0) + fee)

      const driver = embeddedOne(t.driver)
      if (!driver) continue
      const name = embeddedOne(driver.user)?.full_name ?? 'Unknown driver'
      const s =
        byDriver.get(driver.id) ??
        { driverId: driver.id, name, trips: 0, chargedTrips: 0, minutes: 0, revenue: 0, avgMinutes: 0, chargedShare: 0, flagged: [] }
      s.trips++
      s.minutes += mins
      s.revenue += fee
      if (fee > 0) s.chargedTrips++
      byDriver.set(driver.id, s)
    }

    const avgMinutes = trips.length > 0 ? minutes / trips.length : 0
    const chargedShare = trips.length > 0 ? charged / trips.length : 0
    const drivers = [...byDriver.values()].map((s) => {
      s.avgMinutes = s.minutes / s.trips
      s.chargedShare = s.chargedTrips / s.trips
      if (s.trips >= FLAG_MIN_TRIPS) {
        if (avgMinutes > 0 && s.avgMinutes >= FLAG_MULTIPLE * avgMinutes) s.flagged.push('long waits')
        if (chargedShare > 0 && s.chargedShare >= FLAG_MULTIPLE * chargedShare) s.flagged.push('frequent charges')
      }
      return s
    })
    drivers.sort((a, b) => b.flagged.length - a.flagged.length || b.revenue - a.revenue)

    return {
      revenue,
      charged,
      total: trips.length,
      avgMinutes,
      chargedShare,
      dayChart: [...byDay.entries()].map(([label, value]) => ({ label, value })),
      drivers,
      flaggedCount: drivers.filter((d) => d.flagged.length > 0).length,
    }
  }, [trips])

  return (
    <div className="space-y-6">
      <h2 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
        <Timer className="h-6 w-6" />
        Wait Time
      </h2>

      <div className="grid grid-cols-1 gap-4 lg:gap-6 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          title="Wait Revenue"
          value={formatCurrency(derived.revenue)}
          description="Paid to drivers on completed trips"
          icon={DollarSign}
          color="green"
        />
        <MetricCard
          title="Trips Charged"
          value={`${(derived.chargedShare * 100).toFixed(1)}%`}
          description={`${derived.charged.toLocaleString()} of ${derived.total.toLocaleString()} trips with wait time on`}
          icon={Percent}
          color="blue"
        />
        <MetricCard
          title="Average Wait"
          value={`${derived.avgMinutes.toFixed(1)} min`}
          description="Per trip with wait time on"
          icon={Timer}
          color="indigo"
        />
        <MetricCard
          title="Drivers Flagged"
          value={derived.flaggedCount}
          description={`${FLAG_MULTIPLE}× the average wait or charge rate`}
          icon={AlertTriangle}
          color="yellow"
        />
      </div>

      <ChartWrapper
        title="Wait revenue by day"
        description="Guyana time, by trip completion"
        isLoading={isLoading}
        isError={isError}
        isEmpty={derived.dayChart.length === 0}
      >
        <BarChart
          data={derived.dayChart}
          color={CHART_COLORS.primaryStrong}
          valueFormat={(v) => formatCurrency(v)}
          maxXTicks={10}
        />
      </ChartWrapper>

      <ChartWrapper
        title="Wait time by driver"
        description={`Flagged drivers have at least ${FLAG_MIN_TRIPS} trips and ${FLAG_MULTIPLE}× the average wait per trip or share of trips charged.`}
        isLoading={isLoading}
        isError={isError}
        isEmpty={derived.drivers.length === 0}
      >
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-gray-500 border-b border-gray-200">
                <th className="py-2 pr-4">Driver</th>
                <th className="py-2 pr-4 text-right">Trips</th>
                <th className="py-2 pr-4 text-right">Charged</th>
                <th className="py-2 pr-4 text-right">Avg wait</th>
                <th className="py-2 pr-4 text-right">Revenue</th>
                <th className="py-2">Flag</th>
              </tr>
            </thead>
            <tbody>
              {derived.drivers.map((d) => (
                <tr key={d.driverId} className="border-b border-gray-100">
                  <td className="py-2 pr-4">
                    <a href={`/admin/drivers/${d.driverId}`} className="text-primary-strong hover:underline">
                      {d.name}
                    </a>
                  </td>
                  <td className="py-2 pr-4 text-right tabular-nums">{d.trips}</td>
                  <td className="py-2 pr-4 text-right tabular-nums">
                    {d.chargedTrips} ({(d.chargedShare * 100).toFixed(0)}%)
                  </td>
                  <td className="py-2 pr-4 text-right tabular-nums">{d.avgMinutes.toFixed(1)} min</td>
                  <td className="py-2 pr-4 text-right tabular-nums">{formatCurrency(d.revenue)}</td>
                  <td className="py-2">
                    {d.flagged.length > 0 && (
                      <span className="rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800">{d.flagged.join(', ')}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </ChartWrapper>
    </div>
  )
}
