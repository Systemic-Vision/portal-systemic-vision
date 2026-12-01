'use client'

import { useCallback, useEffect, useState } from 'react'
import { Route, Loader2, CheckCircle2, AlertCircle } from 'lucide-react'
import { getTripEditsSettings, setTripEditsSettings } from './actions'
import type { TripEditsSettings } from './types'

const inputClass =
  'w-40 rounded-lg border border-gray-300 px-3 py-2 text-gray-900 shadow-sm focus:border-ring focus:ring-1 focus:ring-ring text-sm'

/**
 * Settings for rider trip edits (add / change / remove / reorder stops):
 * the on/off switch and the minimum driver app build that can receive edits
 * on accepted trips.
 */
export function TripEditsSettingsSection() {
  const [settings, setSettings] = useState<TripEditsSettings | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [minBuild, setMinBuild] = useState('0')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveMsg, setSaveMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const apply = (s: TripEditsSettings) => {
    setSettings(s)
    setEnabled(s.enabled)
    setMinBuild(String(s.minDriverBuild))
  }

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    const res = await getTripEditsSettings()
    if (!res.ok) {
      setLoadError(res.error)
    } else {
      apply(res.settings)
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const buildValid = /^\d+$/.test(minBuild.trim())
  const dirty =
    settings != null &&
    (enabled !== settings.enabled || minBuild.trim() !== String(settings.minDriverBuild))

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!buildValid) return
    setSaving(true)
    setSaveMsg(null)
    try {
      const res = await setTripEditsSettings({ enabled, minDriverBuild: Number(minBuild.trim()) })
      if (!res.ok) {
        setSaveMsg({ kind: 'err', text: res.error })
        return
      }
      apply(res.settings)
      setSaveMsg({ kind: 'ok', text: 'Trip edit settings saved.' })
    } catch (err) {
      setSaveMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Save failed.' })
    } finally {
      setSaving(false)
    }
  }

  const highestPublished = settings?.publishedDriverBuilds.reduce(
    (max, r) => Math.max(max, r.build_number),
    0,
  )

  return (
    <form
      onSubmit={handleSave}
      className="bg-white rounded-xl border border-gray-200 shadow-sm p-6 space-y-5"
    >
      <div>
        <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
          <Route className="h-5 w-5 text-gray-500" aria-hidden />
          Trip edits
        </h2>
        <p className="text-sm text-gray-600 mt-1">
          Lets riders add, change, remove and reorder stops while a request is waiting for a driver
          and during an accepted trip. The fare is recalculated on the server and the driver is
          notified.
        </p>
      </div>

      {loading && (
        <div className="flex items-center gap-2 text-sm text-gray-600">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading trip edit settings…
        </div>
      )}

      {loadError && (
        <div className="flex items-start gap-2 rounded-lg bg-red-50 border border-red-100 px-3 py-2 text-sm text-red-800">
          <AlertCircle className="h-5 w-5 shrink-0 mt-0.5" />
          <span>{loadError}</span>
        </div>
      )}

      {!loading && settings && (
        <>
          {/* On / off */}
          <div className="border border-gray-100 rounded-lg p-4 bg-gray-50/50">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-sm font-semibold text-gray-900">Rider trip editing</p>
                <p className="text-xs text-gray-500 mt-0.5">
                  When off, the rider apps hide the edit buttons and the edit API returns{' '}
                  <code className="bg-gray-100 px-1 rounded">403 TRIP_EDITS_DISABLED</code>.
                </p>
              </div>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => {
                    setEnabled(e.target.checked)
                    setSaveMsg(null)
                  }}
                  className="rounded border-gray-300 text-primary-strong focus:ring-ring"
                />
                <span className={`text-sm font-medium ${enabled ? 'text-emerald-800' : 'text-gray-700'}`}>
                  {enabled ? 'Enabled' : 'Disabled'}
                </span>
              </label>
            </div>
          </div>

          {/* Minimum driver build */}
          <div className="border border-gray-100 rounded-lg p-4 bg-gray-50/50 space-y-3">
            <div>
              <label htmlFor="trip-edits-min-build" className="text-sm font-semibold text-gray-900">
                Minimum driver app build
              </label>
              <p className="text-xs text-gray-500 mt-0.5">
                Riders can only edit an accepted trip when the driver&apos;s app is on this build or
                newer (older apps can&apos;t show the change). Use the build number of the driver
                release that includes trip edits, the number after <code className="bg-gray-100 px-1 rounded">+</code>{' '}
                in the version. <code className="bg-gray-100 px-1 rounded">0</code> turns the check off.
                Edits before a driver accepts are not affected.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <input
                id="trip-edits-min-build"
                type="text"
                inputMode="numeric"
                value={minBuild}
                onChange={(e) => {
                  setMinBuild(e.target.value)
                  setSaveMsg(null)
                }}
                className={inputClass}
                aria-invalid={!buildValid}
              />
              {highestPublished != null && highestPublished > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setMinBuild(String(highestPublished))
                    setSaveMsg(null)
                  }}
                  className="text-sm font-medium text-primary-strong hover:underline"
                >
                  Use latest published driver build ({highestPublished})
                </button>
              )}
            </div>
            {!buildValid && (
              <p className="text-xs text-red-700">Enter a whole number (0 or more).</p>
            )}
            {settings.publishedDriverBuilds.length > 0 && (
              <p className="text-xs text-gray-500">
                Published driver builds:{' '}
                {settings.publishedDriverBuilds
                  .map((r) => `${r.platform} ${r.build_number}`)
                  .join(' · ')}
              </p>
            )}
            <p className="text-xs text-gray-600">
              {settings.minDriverBuild > 0 ? (
                <>
                  With the saved minimum ({settings.minDriverBuild}):{' '}
                  <strong>{settings.driversOnMinBuild}</strong> drivers can receive edits,{' '}
                  <strong>{settings.driversBelowMinBuild}</strong> are on an older or unreported build.
                </>
              ) : (
                <>No build check is applied; all {settings.driversOnMinBuild} drivers can receive edits.</>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={saving || !dirty || !buildValid}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground shadow hover:bg-primary-hover disabled:opacity-50 disabled:pointer-events-none"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              Save trip edit settings
            </button>
            {saveMsg && (
              <span
                className={`inline-flex items-center gap-1.5 text-sm ${
                  saveMsg.kind === 'ok' ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {saveMsg.kind === 'ok' ? (
                  <CheckCircle2 className="h-4 w-4" />
                ) : (
                  <AlertCircle className="h-4 w-4" />
                )}
                {saveMsg.text}
              </span>
            )}
          </div>
        </>
      )}
    </form>
  )
}
