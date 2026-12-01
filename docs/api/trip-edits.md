# Trip edits (add / change / remove / reorder stops)

Gated by `system_config`:
- `trip_edits.enabled`: boolean. When false, both PATCH endpoints return 403 `TRIP_EDITS_DISABLED`.
- `trip_edits.min_driver_build`: post-accept edits return 409 `DRIVER_APP_OUTDATED` if the assigned driver's `driver_profiles.app_build` is lower.
- `trip_edits.free_cancel_minutes`: penalty-free driver cancel window after an edit. Default 2.
- `trip_stops.max`: maximum number of drop-offs, completed and pending combined. Default 10.

`trip_edits.enabled` and `trip_edits.min_driver_build` are editable in the admin portal under **Settings → Trip edits**.

## Pricing
- The fare is the sum of per-leg prices from the `cost-estimates` edge function, called once per leg on the server.
- Client-supplied fares are ignored, both on creation (`POST /api/trip-requests`) and on edits.
- If any leg returns NEGOTIATE, the whole trip has `fare_status = NEGOTIATE` and `estimated_fare = null`.
- On an active trip, legs ending at completed stops keep their stored `leg_fare`. Only legs after the last completed stop (or after the pickup) are repriced.

## PATCH /api/trip-requests/{id}/stops
Rider only, while the request is `requested`.

```json
{
  "expected_version": 0,
  "pickup": { "address": "...", "latitude": 6.8, "longitude": -58.1 },
  "stops": [
    { "id": "<existing request stop id>", "address": "...", "latitude": 6.8, "longitude": -58.1 },
    { "address": "New stop", "latitude": 6.81, "longitude": -58.12 }
  ],
  "dry_run": true
}
```

- `pickup` is optional and only allowed before acceptance.
- If a driver accepted in the meantime and nothing has happened on the trip yet, the edit is applied to the trip instead (`kind: "trip"` in the response).

## PATCH /api/trips/{id}/stops
Rider only, while the trip is `accepted`, `arrived` or `picked_up`.

- Same body, without `pickup`.
- `stops` is the full ordered list of **pending** stops after the edit. Completed stops are never sent.
- Sending the id of a stop the driver has since completed returns 409 `STOP_LOCKED`.
- On success the driver gets an FCM push with `type` and `notification_type` set to `trip_updated`, plus `trip_id`, `edit_id` and `edit_version`.
- `trips.free_cancel_until` is set on success.

### Response (both endpoints)
```json
{
  "kind": "trip",
  "id": "...",
  "dry_run": false,
  "current": { "estimated_fare": 1500, "fare_status": "PRICED", "edit_version": 0 },
  "quote": {
    "estimated_fare": 2300, "fare_status": "PRICED", "estimated_distance_km": 9.4,
    "legs": [{ "stop_id": "...", "address": "...", "distance_km": 4.1, "fare": 1050, "fare_status": "PRICED", "locked": true }]
  },
  "applied": { "edit_id": "...", "edit_version": 1, "free_cancel_until": "2026-12-01T12:02:00Z" }
}
```

- `dry_run: true` returns the quote and writes nothing.
- 409 error codes: `VERSION_CONFLICT`, `STOP_LOCKED`, `REQUEST_ACCEPTED`, `REQUEST_CLOSED`, `TRIP_CLOSED`, `PICKUP_LOCKED`, `DRIVER_APP_OUTDATED`.
- 400 error codes: `NO_STOPS`, `TOO_MANY_STOPS`, `UNKNOWN_STOP`.

## POST /api/trips/{id}/edits/{editId}/ack
- Driver only.
- Sets `trip_edits.driver_acknowledged_at` on this edit and on every earlier unacknowledged edit.

## Changes to PATCH /api/trips/{id}/status
- Accepts `complete_stop_id`, which is preferred over `complete_stop_index` because sequences change when stops are edited.
- Returns 409 `STOP_CHANGED` if the stop is no longer pending.
- `status: completed` marks remaining pending stops `skipped`.
- `actual_fare` is now computed on the server:
  - if nothing was skipped, it is the estimate
  - otherwise it is the completed legs plus one leg from the last completed stop to `completed_latitude/longitude`
  - the client's `actual_fare` is ignored
- Driver cancel with `cancellation_reason: "trip_changed"` before `free_cancel_until` does not create a `driver_request_blocks` row. Send it on the **first** cancel PATCH, because that is when the block trigger fires.
