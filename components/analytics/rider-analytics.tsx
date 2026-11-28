'use client'

import { useQuery } from '@tanstack/react-query'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { Users, Star } from 'lucide-react'
import { MetricCard } from '@/components/dashboard/metric-card'

// Riders use the app for free; rider subscription data is no longer tracked.
type RiderData = {
  rating_average: number | null
}

async function fetchRiderAnalytics() {
  const supabase = createClient()
  const riders = await fetchAllRows<RiderData>(() =>
    supabase
      .from('rider_profiles')
      .select('rating_average')
      .order('id', { ascending: true })
  )
  return { riders }
}

export function RiderAnalytics() {
  const { data } = useQuery({
    queryKey: ['rider-analytics'],
    queryFn: fetchRiderAnalytics,
  })

  const totalRiders = data?.riders.length || 0
  const avgRating = totalRiders > 0 && data?.riders
    ? data.riders.reduce((sum, r) => sum + (r.rating_average || 0), 0) / totalRiders
    : 0

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
          <Users className="h-6 w-6" />
          Rider Analytics
        </h2>
        <p className="mt-1 text-sm text-gray-500">
          Current rider base — not affected by the date range filter
        </p>
      </div>

      {/* Metrics */}
      <div className="grid grid-cols-1 gap-4 lg:gap-6 sm:grid-cols-2">
        <MetricCard
          title="Total Riders"
          value={totalRiders}
          icon={Users}
          color="green"
        />
        <MetricCard
          title="Avg Rating"
          value={avgRating.toFixed(1)}
          icon={Star}
          color="yellow"
        />
      </div>
    </div>
  )
}
