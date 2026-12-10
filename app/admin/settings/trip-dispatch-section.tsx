'use client'

import { useCallback, useEffect, useState } from 'react'
import { Radar, Loader2, CheckCircle2, AlertCircle, RefreshCw } from 'lucide-react'
import { getTripDispatchSettings, setTripDispatchSettings } from './actions'
import type { TripDispatchPreview } from './types'
import {
  describeRadiusTimeline,
  expiresBeforeMaxRadius,
  TRIP_REQUEST_EXPIRY_MINUTES,
  validateTripDispatchConfig,
  type TripDispatchConfig,
  type TripDispatchMode,
  type TripDispatchNumericField,
} from '@/lib/trips/dispatch-config'

const inputClass =
  'w-28 rounded-lg border border-gray-300 px-3 py-2 text-gray-900 shadow-sm focus:border-ring focus:ring-1 focus:ring-ring text-sm disabled:bg-gray-100 disabled:text-gray-500'

type Draft = { mode: TripDispatchMode; heartbeatDriverBuild: string } & Record<TripDispatchNumericField, string>

const FIELDS: { key: TripDispatchNumericField; label: string; unit: string; help: string }[] = [
  { key: 'base_radius_km', label: 'Starting radius', unit: 'km', help: 'Drivers this close to the pickup see the request (and get a push) as soon as it is created.' },
  { key: 'step_km', label: 'Grow by', unit: 'km', help: 'How much the radius widens at each step. 0 = never widen.' },
  { key: 'step_interval_seconds', label: 'Grow every', unit: 'sec', help: 'Time between steps. Newly covered drivers get a push at each step.' },
  { key: 'max_radius_km', label: 'Maximum radius', unit: 'km', help: 'The radius stops growing here and stays until the request expires.' },
  { key: 'location_max_age_seconds', label: 'Driver location newer than', unit: 'sec', help: 'Drivers whose last location is older are treated as not nearby (app closed or in the background).' },
  { key: 'accept_grace_pct', label: 'Accept margin', unit: '%', help: 'A driver may accept if they are within the radius plus this much, so drifting slightly out of range while reading the card is fine.' },
]

const toDraft = (c: TripDispatchConfig, heartbeatDriverBuild: number): Draft => ({
  mode: c.mode,
  base_radius_km: String(c.base_radius_km),
  step_km: String(c.step_km),
  step_interval_seconds: String(c.step_interval_seconds),
  max_radius_km: String(c.max_radius_km),
  location_max_age_seconds: String(c.location_max_age_seconds),
  accept_grace_pct: String(c.accept_grace_pct),
  heartbeatDriverBuild: heartbeatDriverBuild > 0 ? String(heartbeatDriverBuild) : '',
})

const fromDraft = (d: Draft): TripDispatchConfig => {
  const n = (v: string) => (v.trim() === '' ? NaN : Number(v.trim()))
  return {
    mode: d.mode,
    base_radius_km: n(d.base_radius_km),
    step_km: n(d.step_km),
    step_interval_seconds: n(d.step_interval_seconds),
    max_radius_km: n(d.max_radius_km),
    location_max_age_seconds: n(d.location_max_age_seconds),
    accept_grace_pct: n(d.accept_grace_pct),
  }
}

const buildFromDraft = (d: Draft) => (d.heartbeatDriverBuild.trim() === '' ? 0 : Number(d.heartbeatDriverBuild.trim()))

/**
 * Nearby trip dispatch: who sees a new trip request and gets the push.
 * Each request keeps the rule that was saved here when it was created.
 */
export function TripDispatchSettingsSection() {
  const [saved, setSaved] = useState<Draft | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [preview, setPreview] = useState<TripDispatchPreview | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveMsg, setSaveMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const load = useCallback(async (initial: boolean) => {
    if (initial) setLoading(true)
    else setRefreshing(true)
    setLoadError(null)
    const res = await getTripDispatchSettings()
    if (!res.ok) {
      setLoadError(res.error)
    } else {
      const d = toDraft(res.settings.config, res.settings.heartbeatDriverBuild)
      setSaved(d)
      if (initial) setDraft(d)
      setPreview(res.settings.preview)
    }
    setLoading(false)
    setRefreshing(false)
  }, [])

  useEffect(() => {
    void load(true)
  }, [load])

  const config = draft ? fromDraft(draft) : null
  const build = draft ? buildFromDraft(draft) : 0
  const buildValid = Number.isInteger(build) && build >= 0
  const problems = config ? validateTripDispatchConfig(config) : []
  if (!buildValid) problems.push('Heartbeat driver build must be a whole number')
  const valid = problems.length === 0
  const dirty = saved != null && draft != null && JSON.stringify(saved) !== JSON.stringify(draft)
  const nearby = draft?.mode === 'nearby'

  const update = (patch: Partial<Draft>) => {
    setDraft((d) => (d ? { ...d, ...patch } : d))
    setSaveMsg(null)
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!config || !valid) return
    setSaving(true)
    setSaveMsg(null)
    try {
      const res = await setTripDispatchSettings({ config, heartbeatDriverBuild: build })
      if (!res.ok) {
        setSaveMsg({ kind: 'err', text: res.error })
        return
      }
      const d = toDraft(res.settings.config, res.settings.heartbeatDriverBuild)
      setSaved(d)
      setDraft(d)
      setPreview(res.settings.preview)
      setSaveMsg({ kind: 'ok', text: 'Dispatch settings saved. New requests use them; open requests keep their rule.' })
    } catch (err) {
      setSaveMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Save failed.' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={handleSave} className="bg-white rounded-xl border border-gray-200 shadow-sm p-6 space-y-5">
      <div>
        <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
          <Radar className="h-5 w-5 text-gray-500" aria-hidden />
          Trip request dispatch
        </h2>
        <p className="text-sm text-gray-600 mt-1">
          Choose which drivers see a new trip request and get the push. Only drivers who are online,
          not on a trip, approved and subscribed are ever included.
        </p>
      </div>

      {loading && (
        <div className="flex items-center gap-2 text-sm text-gray-600">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading dispatch settings…
        </div>
      )}

      {loadError && (
        <div className="flex items-start gap-2 rounded-lg bg-red-50 border border-red-100 px-3 py-2 text-sm text-red-800">
          <AlertCircle className="h-5 w-5 shrink-0 mt-0.5" />
          <span>{loadError}</span>
        </div>
      )}

      {!loading && draft && (
        <>
          <fieldset className="border border-gray-100 rounded-lg p-4 bg-gray-50/50 space-y-3">
            <legend className="sr-only">Dispatch mode</legend>
            {(
              [
                { value: 'nearby', title: 'Nearby drivers only', text: 'Drivers near the pickup. The search area starts small and widens while the request waits.' },
                { value: 'all', title: 'All drivers', text: 'Every eligible driver, wherever they are.' },
              ] as const
            ).map((o) => (
              <label key={o.value} className="flex items-start gap-3 cursor-pointer">
                <input
                  type="radio"
                  name="dispatch-mode"
                  value={o.value}
                  checked={draft.mode === o.value}
                  onChange={() => update({ mode: o.value })}
                  className="mt-1 border-gray-300 text-primary-strong focus:ring-ring"
                />
                <span>
                  <span className="block text-sm font-semibold text-gray-900">{o.title}</span>
                  <span className="block text-xs text-gray-500 mt-0.5">{o.text}</span>
                </span>
              </label>
            ))}
          </fieldset>

          <div className="border border-gray-100 rounded-lg p-4 bg-gray-50/50 grid gap-4 sm:grid-cols-2">
            {FIELDS.map((f) => (
              <div key={f.key}>
                <label htmlFor={`dispatch-${f.key}`} className="text-sm font-semibold text-gray-900">
                  {f.label}
                </label>
                <div className="flex items-center gap-2 mt-1">
                  <input
                    id={`dispatch-${f.key}`}
                    type="text"
                    inputMode="decimal"
                    value={draft[f.key]}
                    disabled={!nearby}
                    onChange={(e) => update({ [f.key]: e.target.value } as Partial<Draft>)}
                    className={inputClass}
                  />
                  <span className="text-sm text-gray-500">{f.unit}</span>
                </div>
                <p className="text-xs text-gray-500 mt-1">{f.help}</p>
              </div>
            ))}
          </div>

          {!valid && (
            <ul className="text-xs text-red-700 list-disc pl-5 space-y-0.5">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}

          {valid && config && nearby && (
            <div className="border border-gray-100 rounded-lg p-4 bg-gray-50/50 space-y-1 text-sm text-gray-900">
              <p>{describeRadiusTimeline(config)}</p>
              {expiresBeforeMaxRadius(config) && (
                <p className="text-amber-800">
                  Requests expire after {TRIP_REQUEST_EXPIRY_MINUTES} min, before the maximum radius is reached.
                </p>
              )}
            </div>
          )}

          <div className="border border-gray-100 rounded-lg p-4 bg-gray-50/50 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-semibold text-gray-900">Drivers reachable right now</p>
              <button
                type="button"
                onClick={() => void load(false)}
                disabled={refreshing}
                className="inline-flex items-center gap-1.5 text-xs text-gray-600 hover:text-gray-900 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} /> Refresh
              </button>
            </div>
            {preview ? (
              <ul className="text-sm text-gray-700 space-y-1">
                <li>
                  <strong className="text-gray-900">{preview.eligibleOnline}</strong> eligible drivers online
                  (all-drivers mode reaches these).
                </li>
                <li>
                  <strong className="text-gray-900">{preview.freshLocation}</strong> of them sent their location in
                  the last {Math.round(preview.locationMaxAgeSeconds / 60)} min (nearby mode can only reach these).
                </li>
                {preview.onHeartbeatBuild != null && (
                  <li>
                    <strong className="text-gray-900">{preview.onHeartbeatBuild}</strong> of them run driver build{' '}
                    {saved?.heartbeatDriverBuild} or later.
                  </li>
                )}
              </ul>
            ) : (
              <p className="text-sm text-gray-500">Preview unavailable.</p>
            )}
            <div>
              <label htmlFor="dispatch-heartbeat-build" className="text-xs font-semibold text-gray-900">
                First driver build with the location heartbeat
              </label>
              <div className="flex items-center gap-2 mt-1">
                <input
                  id="dispatch-heartbeat-build"
                  type="text"
                  inputMode="numeric"
                  placeholder="not set"
                  value={draft.heartbeatDriverBuild}
                  onChange={(e) => update({ heartbeatDriverBuild: e.target.value })}
                  className={inputClass}
                />
              </div>
              <p className="text-xs text-gray-500 mt-1">
                Older driver builds don&apos;t send their location while parked, so they drop out of nearby
                dispatch. Switch to nearby once most online drivers are on this build. Used for this preview only.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={saving || !dirty || !valid}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground shadow hover:bg-primary-hover disabled:opacity-50 disabled:pointer-events-none"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              Save dispatch settings
            </button>
            {saveMsg && (
              <span
                className={`inline-flex items-center gap-1.5 text-sm ${
                  saveMsg.kind === 'ok' ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {saveMsg.kind === 'ok' ? <CheckCircle2 className="h-4 w-4" /> : <AlertCircle className="h-4 w-4" />}
                {saveMsg.text}
              </span>
            )}
          </div>
          <p className="text-xs text-gray-500">Changes apply to new requests only.</p>
        </>
      )}
    </form>
  )
}
