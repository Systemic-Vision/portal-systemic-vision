import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import {
  handleApiError,
  AuthenticationError,
  AuthorizationError,
  NotFoundError,
  ConflictError,
} from "@/lib/errors";
import { validate, updateTripStatusSchema } from "@/lib/validation";
import { logger } from "@/lib/logger";
import { sendNotificationsToUsers } from "@/lib/firebase/notifications";
import {
  completeStopsNearEnd,
  computeFinalFare,
  createUntypedServiceClient,
} from "@/lib/trips/edit-trip";
import { closeTripWaits, settleTripWaits } from "@/lib/trips/wait-time";

function createSupabaseClientWithToken(accessToken: string) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("Missing Supabase environment variables");
  }

  return createClient(supabaseUrl, supabaseAnonKey, {
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

function createSupabaseServiceClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Missing Supabase environment variables");
  }

  return createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

function extractBearerToken(request: NextRequest): string | null {
  const authHeader = request.headers.get("authorization");
  if (!authHeader) return null;
  const parts = authHeader.split(" ");
  if (parts.length !== 2 || parts[0] !== "Bearer") return null;
  return parts[1];
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } },
) {
  try {
    const tripId = params.id;

    // 1. Extract and validate Bearer token
    const accessToken = extractBearerToken(request);
    if (!accessToken) {
      const { response, statusCode } = handleApiError(
        new AuthenticationError(
          "Missing or invalid Authorization header. Expected: Bearer <token>",
        ),
      );
      return NextResponse.json(response, { status: statusCode });
    }

    // 2. Verify token and get auth user
    const authClient = createSupabaseClientWithToken(accessToken);
    const {
      data: { user: authUser },
      error: authError,
    } = await authClient.auth.getUser();

    if (authError || !authUser) {
      logger.warn("Invalid or expired token", { error: authError });
      const { response, statusCode } = handleApiError(
        new AuthenticationError("Invalid or expired token."),
      );
      return NextResponse.json(response, { status: statusCode });
    }

    // 3. Verify user exists and is a driver (use auth client — untyped, matches trip-requests pattern)
    const serviceClient = createSupabaseServiceClient();

    const { data: user, error: userError } = await authClient
      .from("users")
      .select("id, role")
      .eq("auth_id", authUser.id)
      .single();

    if (userError || !user) {
      logger.warn("User not found", { authId: authUser.id, error: userError });
      const { response, statusCode } = handleApiError(
        new AuthenticationError("User not found."),
      );
      return NextResponse.json(response, { status: statusCode });
    }

    // if (user.role !== 'driver') {
    //   const { response, statusCode } = handleApiError(
    //     new AuthorizationError('Only drivers can update trip status.')
    //   )
    //   return NextResponse.json(response, { status: statusCode })
    // }

    // 4. Parse and validate request body
    let body: unknown;
    try {
      body = await request.json();
    } catch (error) {
      logger.error("Failed to parse request body", error);
      const { response, statusCode } = handleApiError(
        new Error("Invalid JSON in request body."),
      );
      return NextResponse.json(response, { status: statusCode });
    }

    const validatedBody = validate(updateTripStatusSchema, body);
    let { status } = validatedBody;
    const completeStopIndex = validatedBody.complete_stop_index;
    const completeStopId = validatedBody.complete_stop_id;
    const isStopCompletion =
      completeStopIndex !== undefined || completeStopId !== undefined;

    // 5. Fetch trip and verify driver ownership
    const { data: trip, error: tripError } = await serviceClient
      .from("trips")
      .select("id, rider_id, driver_id, status, current_stop_index")
      .eq("id", tripId)
      .single();

    if (tripError || !trip) {
      const { response, statusCode } = handleApiError(
        new NotFoundError("Trip not found."),
      );
      return NextResponse.json(response, { status: statusCode });
    }

    // The driver app cancels in two PATCHes (placeholder reason, then the real
    // reason typed later), so a cancel request can arrive for a trip that is
    // already cancelled. Used below to keep the reopen and the rider push
    // idempotent.
    const wasAlreadyCancelled = trip.status === "cancelled";

    // Resolve driver_profiles.user_id → users.id mapping
    const { data: driverProfile } = await serviceClient
      .from("driver_profiles")
      .select("id")
      .eq("user_id", user.id)
      .single();

    if (!driverProfile || trip.driver_id !== driverProfile.id) {
      const { response, statusCode } = handleApiError(
        new AuthorizationError("You are not the driver for this trip."),
      );
      return NextResponse.json(response, { status: statusCode });
    }

    // 6. Handle multi-dropoff stop completion
    let stopCompletionMeta: {
      completedSequence: number;
      totalStops: number;
      tripFullyCompleted: boolean;
    } | null = null;

    if (isStopCompletion && status === "picked_up") {
      // Prefer the stop id: sequences change when the rider edits the trip.
      let stopQuery = serviceClient
        .from("trip_stops")
        .select("id, sequence, status")
        .eq("trip_id", tripId);
      stopQuery =
        completeStopId !== undefined
          ? stopQuery.eq("id", completeStopId)
          : stopQuery.eq("sequence", (completeStopIndex as number) + 1);
      const { data: stopRow, error: stopFetchError } =
        await stopQuery.maybeSingle();

      if (stopFetchError || !stopRow) {
        // A stop id that is gone was removed by a rider edit: tell the app to
        // refresh rather than reporting a generic not-found.
        const { response, statusCode } = handleApiError(
          !stopFetchError && completeStopId !== undefined
            ? new ConflictError(
                "This stop was changed by the rider. Refresh the trip.",
                "STOP_CHANGED",
              )
            : new NotFoundError("Stop not found for this trip."),
        );
        return NextResponse.json(response, { status: statusCode });
      }
      const stopSequence = stopRow.sequence as number;

      if (stopRow.status !== "pending") {
        const { response, statusCode } = handleApiError(
          new Error(`Stop ${stopSequence} is already completed.`),
        );
        return NextResponse.json(response, { status: statusCode });
      }

      const completedAt = validatedBody.completed_at
        ? new Date(validatedBody.completed_at).toISOString()
        : new Date().toISOString();

      const stopUpdate: Record<string, unknown> = {
        status: "completed",
        completed_at: completedAt,
      };
      if (validatedBody.completed_latitude !== undefined) {
        stopUpdate.completed_latitude = validatedBody.completed_latitude;
      }
      if (validatedBody.completed_longitude !== undefined) {
        stopUpdate.completed_longitude = validatedBody.completed_longitude;
      }

      // Only while still pending, so a concurrent rider edit (which deletes
      // and re-inserts pending stops under a lock) cannot be overwritten.
      const { data: updatedStops, error: stopUpdateError } = await serviceClient
        .from("trip_stops")
        .update(stopUpdate)
        .eq("id", stopRow.id)
        .eq("status", "pending")
        .select("id");

      if (!stopUpdateError && (updatedStops ?? []).length === 0) {
        const { response, statusCode } = handleApiError(
          new ConflictError(
            "This stop was changed by the rider. Refresh the trip.",
            "STOP_CHANGED",
          ),
        );
        return NextResponse.json(response, { status: statusCode });
      }

      if (stopUpdateError) {
        logger.error("Failed to complete trip stop", stopUpdateError, {
          tripId,
          stopSequence,
        });
        const { response, statusCode } = handleApiError(stopUpdateError);
        return NextResponse.json(response, { status: statusCode });
      }

      const { count: totalStops } = await serviceClient
        .from("trip_stops")
        .select("id", { count: "exact", head: true })
        .eq("trip_id", tripId);

      const { count: remainingPending } = await serviceClient
        .from("trip_stops")
        .select("id", { count: "exact", head: true })
        .eq("trip_id", tripId)
        .eq("status", "pending");

      const total = totalStops ?? 0;
      const isLastStop = (remainingPending ?? 0) === 0;

      stopCompletionMeta = {
        completedSequence: stopSequence,
        totalStops: total,
        tripFullyCompleted: isLastStop,
      };

      if (isLastStop) {
        status = "completed";
      } else {
        // Completing a stop ends any running wait (the completion path below
        // handles the last stop).
        try {
          await closeTripWaits(
            createUntypedServiceClient(),
            tripId,
            "status_change",
            completedAt,
          );
        } catch (error) {
          logger.warn("Failed to end running wait on stop completion", {
            tripId,
            error,
          });
        }
      }
    }

    // 7. Build updates object
    const updates: Record<string, unknown> = { status };

    if (isStopCompletion) {
      const { count: completedStops } = await serviceClient
        .from("trip_stops")
        .select("id", { count: "exact", head: true })
        .eq("trip_id", tripId)
        .eq("status", "completed");

      updates.current_stop_index = completedStops ?? 0;
    }

    if (status === "picked_up" && !isStopCompletion) {
      updates.picked_up_at = new Date().toISOString();
    } else if (status === "completed") {
      updates.completed_at = validatedBody.completed_at
        ? new Date(validatedBody.completed_at).toISOString()
        : new Date().toISOString();
      if (validatedBody.completed_latitude !== undefined) {
        updates.completed_latitude = validatedBody.completed_latitude;
      }
      if (validatedBody.completed_longitude !== undefined) {
        updates.completed_longitude = validatedBody.completed_longitude;
      }
      if (validatedBody.actual_distance_km !== undefined) {
        updates.actual_distance_km = validatedBody.actual_distance_km;
      }
      // Ending with stops still pending: mark them skipped. The final fare is
      // computed server-side (completed legs + a leg to the end point); the
      // client's actual_fare is ignored.
      const endPoint =
        validatedBody.completed_latitude !== undefined &&
        validatedBody.completed_longitude !== undefined
          ? {
              lat: validatedBody.completed_latitude,
              lng: validatedBody.completed_longitude,
            }
          : null;
      const untyped = createUntypedServiceClient();
      // undefined = the final fare could not be computed (estimate is kept).
      let baseFare: number | null | undefined;
      try {
        await completeStopsNearEnd(
          untyped,
          tripId,
          endPoint,
          updates.completed_at as string,
        );
        const finalFare = await computeFinalFare(untyped, tripId, endPoint);
        updates.actual_fare = finalFare.fare;
        baseFare = finalFare.fare;
        if (finalFare.skippedCount > 0) {
          updates.fare_status = finalFare.fareStatus;
        }
      } catch (error) {
        logger.warn("Final fare computation failed; keeping estimate", {
          tripId,
          error,
        });
      }

      // Wait time: end any running wait, then add the charge after the fare
      // rules (the charge itself is not rounded). NEGOTIATE trips keep a NULL
      // actual_fare; wait_fee is still stored and shown separately.
      try {
        const waits = await settleTripWaits(
          untyped,
          tripId,
          updates.completed_at as string,
        );
        if (waits) {
          updates.wait_minutes_total = waits.totalMinutes;
          updates.wait_billable_minutes = waits.billableMinutes;
          updates.wait_fee = waits.fee;
          if (baseFare === undefined) {
            const { data: est } = await untyped
              .from("trips")
              .select("estimated_fare, fare_status")
              .eq("id", tripId)
              .maybeSingle();
            baseFare =
              est?.fare_status === "PRICED" && est.estimated_fare != null
                ? Number(est.estimated_fare)
                : null;
          }
          if (baseFare != null) {
            updates.actual_fare = baseFare + waits.fee;
          }
        }
      } catch (error) {
        logger.warn("Wait time settlement failed; no wait charge", {
          tripId,
          error,
        });
      }
      const { error: skipError } = await serviceClient
        .from("trip_stops")
        .update({ status: "skipped" })
        .eq("trip_id", tripId)
        .eq("status", "pending");
      if (skipError) {
        logger.warn("Failed to mark remaining stops skipped", {
          tripId,
          error: skipError,
        });
      }
    } else if (status === "cancelled") {
      updates.cancelled_at = new Date().toISOString();
      if (validatedBody.cancellation_reason !== undefined) {
        updates.cancellation_reason = validatedBody.cancellation_reason;
        updates.cancelled_by_user_id = user.id;
        updates.cancelled_at = new Date().toISOString();
      }
    }

    // 8. Update the trip
    const { error: updateError } = await serviceClient
      .from("trips")
      .update(updates)
      .eq("id", tripId);

    if (updateError) {
      logger.error("Failed to update trip status", updateError, {
        tripId,
        status,
      });
      const { response, statusCode } = handleApiError(updateError);
      return NextResponse.json(response, { status: statusCode });
    }

    logger.info("Trip status updated", { tripId, status });

    // 9. On cancellation, hand the linked trip_request back to the pool.
    //
    // This MUST go through reopen_trip_request_after_cancel, which takes the
    // same FOR UPDATE lock on trip_requests that accept_trip_request takes. A
    // plain UPDATE here races the accept RPC and can hand a request that
    // another driver already holds back to the pool — that is what produced
    // the duplicate-driver reports. The RPC also makes the repeated cancel
    // PATCH a no-op.
    let requestReopened = false;
    if (status === "cancelled") {
      const { data: reopenData, error: reopenError } = await serviceClient.rpc(
        "reopen_trip_request_after_cancel",
        { p_trip_id: tripId },
      );

      if (reopenError) {
        logger.warn("Failed to reopen trip_request on cancellation", {
          tripId,
          error: reopenError,
        });
      } else {
        const row = (Array.isArray(reopenData) ? reopenData[0] : reopenData) as
          | { reopened?: boolean; trip_request_id?: string; outcome?: string }
          | null
          | undefined;
        requestReopened = row?.reopened === true;
        logger.info("Reopen trip_request result", {
          tripId,
          requestId: row?.trip_request_id,
          outcome: row?.outcome,
        });
      }
    }

    // 10. Send push notification to rider (fire-and-forget)
    //
    // Skipped when the trip was already cancelled: the driver app's two-step
    // cancel would otherwise push the rider twice for one cancellation.
    const riderId = trip.rider_id;
    const skipRiderPush = status === "cancelled" && wasAlreadyCancelled;
    if (riderId && !skipRiderPush) {
      let title: string;
      let notificationBody: string;
      let notificationType = `trip_${status}`;

      if (stopCompletionMeta && !stopCompletionMeta.tripFullyCompleted) {
        title = "Stop Completed";
        notificationBody = `Stop ${stopCompletionMeta.completedSequence} of ${stopCompletionMeta.totalStops} completed.`;
      } else if (status === "picked_up") {
        title = "Driver Arrived";
        notificationBody = "Your driver has arrived at the pickup location";
      } else if (status === "completed") {
        title = "Trip Completed";
        notificationBody =
          "Your trip has been completed. Thank you for using Links!";
      } else if (requestReopened) {
        // The request went back to the pool, so the rider is being re-matched
        // rather than left without a ride. Distinct type so the rider app can
        // route them back to the searching screen.
        title = "Trip Cancelled";
        notificationBody =
          "Your driver cancelled — we're finding you another driver";
        notificationType = "trip_cancelled_reopened";
      } else {
        title = "Trip Cancelled";
        notificationBody = "Your trip has been cancelled by the driver";
      }

      // Resolve rider user_id from rider_profiles (fire-and-forget)
      Promise.resolve(
        serviceClient
          .from("rider_profiles")
          .select("user_id")
          .eq("id", riderId)
          .single(),
      )
        .then(({ data: riderProfile }) => {
          if (!riderProfile?.user_id) return;
          return sendNotificationsToUsers(
            [riderProfile.user_id],
            title,
            notificationBody,
            "rider",
            { trip_id: tripId, notification_type: notificationType },
          );
        })
        .catch((error) => {
          logger.warn("Failed to send trip status notification to rider", {
            tripId,
            status,
            error,
          });
        });
    }

    return NextResponse.json({ success: true, tripId }, { status: 200 });
  } catch (error) {
    logger.error("Unexpected error updating trip status", error);
    const { response, statusCode } = handleApiError(error);
    return NextResponse.json(response, { status: statusCode });
  }
}
