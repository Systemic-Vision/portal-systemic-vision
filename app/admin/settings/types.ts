import type { AppVersionAppType, AppVersionPlatform } from '@/types/database'

export type AppVersionConfigRow = {
  app_type: AppVersionAppType
  platform: AppVersionPlatform
  version_string: string
  build_number: number
  mandatory_update: boolean
  updated_at: string
}

export type GetAppVersionConfigResult =
  | { ok: true; rows: AppVersionConfigRow[] }
  | { ok: false; error: string }

export type UpdateAppVersionConfigResult =
  | { ok: true }
  | { ok: false; error: string }

export type AppVersionConfigInput = {
  app_type: AppVersionAppType
  platform: AppVersionPlatform
  version_string: string
  build_number: string
  mandatory_update: boolean
}

export type GetTripRequestsConfigResult =
  | { ok: true; enabled: boolean }
  | { ok: false; error: string }

export type SetTripRequestsEnabledResult =
  | { ok: true }
  | { ok: false; error: string }

export type PanicSettings = {
  enabled: boolean
  /** E.164 support numbers that receive the alert SMS. */
  numbers: string[]
  /** Human-friendly number shown on the tracking page / in SMS. */
  display: string
  testMode: boolean
  testNumber: string | null
  /** Env forces test mode on (DB cannot turn it off). */
  envTestModeForced: boolean
  twilioConfigured: boolean
}

export type PanicSettingsInput = {
  enabled: boolean
  numbers: string[]
  display: string
  testMode: boolean
  testNumber: string | null
}

export type GetPanicSettingsResult =
  | { ok: true; settings: PanicSettings }
  | { ok: false; error: string }

export type SetPanicSettingsResult =
  | { ok: true; settings: PanicSettings }
  | { ok: false; error: string }

export type SendPanicTestSmsResult =
  | { ok: true; sid: string; to: string }
  | { ok: false; error: string }

export type TripEditsSettings = {
  /** system_config `trip_edits.enabled` */
  enabled: boolean
  /** system_config `trip_edits.min_driver_build` (0 = no build check) */
  minDriverBuild: number
  /** Published driver builds from app_version_config, for reference. */
  publishedDriverBuilds: { platform: string; build_number: number }[]
  /** Drivers whose reported app_build >= minDriverBuild. */
  driversOnMinBuild: number
  /** Drivers with an older or unreported app_build. */
  driversBelowMinBuild: number
}

export type GetTripEditsSettingsResult =
  | { ok: true; settings: TripEditsSettings }
  | { ok: false; error: string }

export type SetTripEditsSettingsResult =
  | { ok: true; settings: TripEditsSettings }
  | { ok: false; error: string }

export type GetWaitTimeSettingsResult =
  | { ok: true; settings: import('@/lib/pricing/wait-fee').WaitTimeConfig }
  | { ok: false; error: string }

export type SetWaitTimeSettingsResult = GetWaitTimeSettingsResult

export type TripDispatchPreview = {
  /** Approved, subscribed, online drivers not on a trip. */
  eligibleOnline: number
  /** Of those, how many have a location newer than the freshness limit (what nearby mode can reach). */
  freshLocation: number
  /** Of those, how many report app_build >= heartbeatDriverBuild; null when no build is set. */
  onHeartbeatBuild: number | null
  locationMaxAgeSeconds: number
}

export type TripDispatchSettings = {
  /** system_config `trip_dispatch` */
  config: import('@/lib/trips/dispatch-config').TripDispatchConfig
  /** system_config `trip_dispatch.heartbeat_driver_build` (0 = not set). Preview only. */
  heartbeatDriverBuild: number
  preview: TripDispatchPreview | null
}

export type GetTripDispatchSettingsResult =
  | { ok: true; settings: TripDispatchSettings }
  | { ok: false; error: string }

export type SetTripDispatchSettingsResult = GetTripDispatchSettingsResult
