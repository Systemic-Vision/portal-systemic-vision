'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Timer, Loader2, CheckCircle2, AlertCircle } from 'lucide-react'
import { getWaitTimeSettings, setWaitTimeSettings } from './actions'
import {
  computeWaitFee,
  describeWaitTimeRule,
  validateWaitTimeConfig,
  type WaitTimeConfig,
} from '@/lib/pricing/wait-fee'

const inputClass =
  'w-28 rounded-lg border border-gray-300 px-3 py-2 text-gray-900 shadow-sm focus:border-ring focus:ring-1 focus:ring-ring text-sm'

type NumericField = Exclude<keyof WaitTimeConfig, 'enabled'>
type Draft = { enabled: boolean } & Record<NumericField, string>

const FIELDS: { key: NumericField; label: string; unit: string; help: string }[] = [
  { key: 'block_price', label: 'Price per block', unit: 'GYD', help: 'Charged for each full block waited.' },
  { key: 'block_minutes', label: 'Block length', unit: 'min', help: 'Only completed blocks are charged.' },
  { key: 'grace_minutes', label: 'Free minutes', unit: 'min', help: 'Taken off once per trip, before blocks are counted.' },
  { key: 'max_billable_minutes', label: 'Most billable per trip', unit: 'min', help: 'Waiting beyond this is not charged.' },
  { key: 'pickup_radius_m', label: 'Pickup radius', unit: 'm', help: 'How close to pickup the driver must be to start a wait there.' },
  { key: 'reminder_after_minutes', label: 'Driver reminder after', unit: 'min', help: '"Still waiting?" notification on the driver\'s phone.' },
]

const toDraft = (c: WaitTimeConfig): Draft => ({
  enabled: c.enabled,
  block_minutes: String(c.block_minutes),
  block_price: String(c.block_price),
  grace_minutes: String(c.grace_minutes),
  max_billable_minutes: String(c.max_billable_minutes),
  pickup_radius_m: String(c.pickup_radius_m),
  reminder_after_minutes: String(c.reminder_after_minutes),
})

const fromDraft = (d: Draft): WaitTimeConfig => {
  const n = (v: string) => (v.trim() === '' ? NaN : Number(v.trim()))
  return {
    enabled: d.enabled,
    block_minutes: n(d.block_minutes),
    block_price: n(d.block_price),
    grace_minutes: n(d.grace_minutes),
    max_billable_minutes: n(d.max_billable_minutes),
    pickup_radius_m: n(d.pickup_radius_m),
    reminder_after_minutes: n(d.reminder_after_minutes),
  }
}

const money = (v: number) => `$${v.toLocaleString('en-US')}`

/**
 * Wait time charges: the driver starts and ends wait timers; the rider pays
 * for completed blocks after the free minutes. Each trip keeps the rule that
 * was saved here when the trip was created.
 */
export function WaitTimeSettingsSection() {
  const [saved, setSaved] = useState<WaitTimeConfig | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [previewMinutes, setPreviewMinutes] = useState('23')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveMsg, setSaveMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    const res = await getWaitTimeSettings()
    if (!res.ok) {
      setLoadError(res.error)
    } else {
      setSaved(res.settings)
      setDraft(toDraft(res.settings))
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const config = draft ? fromDraft(draft) : null
  const problems = config ? validateWaitTimeConfig(config) : []
  const valid = problems.length === 0
  const dirty = saved != null && draft != null && JSON.stringify(toDraft(saved)) !== JSON.stringify(draft)

  const preview = useMemo(() => {
    const minutes = Number(previewMinutes)
    if (!config || !valid || !Number.isFinite(minutes) || minutes < 0) return null
    return computeWaitFee(minutes, config)
  }, [config, valid, previewMinutes])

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
      const res = await setWaitTimeSettings(config)
      if (!res.ok) {
        setSaveMsg({ kind: 'err', text: res.error })
        return
      }
      setSaved(res.settings)
      setDraft(toDraft(res.settings))
      setSaveMsg({ kind: 'ok', text: 'Wait time settings saved. New trips use them; trips already running keep their rule.' })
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
          <Timer className="h-5 w-5 text-gray-500" aria-hidden />
          Wait time
        </h2>
        <p className="text-sm text-gray-600 mt-1">
          Drivers start and end a wait timer at pickup (when the rider is late) or during the trip.
          All waits on a trip are added up, the free minutes are taken off once, and the rider pays
          for each completed block. The charge is added to the fare and goes to the driver.
        </p>
      </div>

      {loading && (
        <div className="flex items-center gap-2 text-sm text-gray-600">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading wait time settings…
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
          <div className="border border-gray-100 rounded-lg p-4 bg-gray-50/50">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-sm font-semibold text-gray-900">Wait time charges</p>
                <p className="text-xs text-gray-500 mt-0.5">
                  When off, new trips have no wait timer and drivers can&apos;t start new waits.
                </p>
              </div>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(e) => update({ enabled: e.target.checked })}
                  className="rounded border-gray-300 text-primary-strong focus:ring-ring"
                />
                <span className={`text-sm font-medium ${draft.enabled ? 'text-emerald-800' : 'text-gray-700'}`}>
                  {draft.enabled ? 'Enabled' : 'Disabled'}
                </span>
              </label>
            </div>
          </div>

          <div className="border border-gray-100 rounded-lg p-4 bg-gray-50/50 grid gap-4 sm:grid-cols-2">
            {FIELDS.map((f) => (
              <div key={f.key}>
                <label htmlFor={`wait-${f.key}`} className="text-sm font-semibold text-gray-900">
                  {f.label}
                </label>
                <div className="flex items-center gap-2 mt-1">
                  <input
                    id={`wait-${f.key}`}
                    type="text"
                    inputMode="numeric"
                    value={draft[f.key]}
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

          {valid && config && (
            <div className="border border-gray-100 rounded-lg p-4 bg-gray-50/50 space-y-3">
              <p className="text-sm text-gray-900">
                Riders are told: <strong>&ldquo;{describeWaitTimeRule(config)}&rdquo;</strong>
              </p>
              <div className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
                <label htmlFor="wait-preview">Try a wait of</label>
                <input
                  id="wait-preview"
                  type="text"
                  inputMode="numeric"
                  value={previewMinutes}
                  onChange={(e) => setPreviewMinutes(e.target.value)}
                  className="w-20 rounded-lg border border-gray-300 px-2 py-1 text-sm"
                />
                <span>min</span>
                {preview && (
                  <span className="font-medium text-gray-900">
                    → {preview.billableMinutes} billable{preview.capped ? ' (cap)' : ''} → {preview.blocks}{' '}
                    {preview.blocks === 1 ? 'block' : 'blocks'} → {money(preview.fee)}
                  </span>
                )}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={saving || !dirty || !valid}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground shadow hover:bg-primary-hover disabled:opacity-50 disabled:pointer-events-none"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              Save wait time settings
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
        </>
      )}
    </form>
  )
}
