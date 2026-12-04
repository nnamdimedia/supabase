import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getGoogleAccessToken } from "../_shared/google-auth.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ADMIN_CALENDAR_EMAIL = Deno.env.get("ADMIN_CALENDAR_EMAIL") || "dm@charlesnnamdi.com";
const DEFAULT_TIMEZONE = "America/New_York";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-goog-channel-id, x-goog-resource-state, x-goog-resource-id",
};

interface GoogleEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  transparency?: string; // "opaque" (Busy) | "transparent" (Free)
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: Array<{
    email?: string;
    responseStatus?: "needsAction" | "declined" | "tentative" | "accepted";
  }>;
  extendedProperties?: {
    private?: Record<string, string>;
  };
}

interface FamilyCalendarConfig {
  calendar_id: string;
  label?: string;
}

// ---------------------------------------------------------------------------
// 1. Google Calendar API Helper (Reuses ../_shared/google-auth.ts)
// ---------------------------------------------------------------------------
async function googleCalendarFetch(
  accessToken: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return await fetch(`https://www.googleapis.com/calendar/v3${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
}

// ---------------------------------------------------------------------------
// 2. Date & Window Formatting Helpers
// ---------------------------------------------------------------------------
function parseEventWindow(ev: GoogleEvent): { startsAt: string; endsAt: string; timezone: string } | null {
  if (!ev.start || !ev.end) return null;
  const tz = ev.start.timeZone || DEFAULT_TIMEZONE;

  if (ev.start.dateTime && ev.end.dateTime) {
    return {
      startsAt: new Date(ev.start.dateTime).toISOString(),
      endsAt: new Date(ev.end.dateTime).toISOString(),
      timezone: tz,
    };
  }

  // All-day event (YYYY-MM-DD)
  if (ev.start.date && ev.end.date) {
    return {
      startsAt: `${ev.start.date}T00:00:00-05:00`,
      endsAt: `${ev.end.date}T00:00:00-05:00`,
      timezone: tz,
    };
  }

  return null;
}

function formatReadableWindow(startsAtIso: string, endsAtIso: string, tz = DEFAULT_TIMEZONE): string {
  const start = new Date(startsAtIso);
  const end = new Date(endsAtIso);
  const dateFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const timeFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "numeric",
    minute: "2-digit",
  });
  return `${dateFmt.format(start)} • ${timeFmt.format(start)} – ${timeFmt.format(end)}`;
}

// ---------------------------------------------------------------------------
// 3. System Attendee Invite Management (Native Mobile Yes / Maybe / No)
// ---------------------------------------------------------------------------
async function createReviewInvite(
  accessToken: string,
  ev: GoogleEvent,
  window: { startsAt: string; endsAt: string; timezone: string },
  holdExpiresAt: string | null,
): Promise<string | null> {
  const title = ev.summary?.trim() || "Family Calendar Event";
  const expiryLabel = holdExpiresAt
    ? new Intl.DateTimeFormat("en-US", {
        timeZone: window.timezone,
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(new Date(holdExpiresAt))
    : "4 hours";

  const payload = {
    summary: `[REVIEW HOLD] ${title}`,
    description: [
      `Family calendar hold placed across Nnamdi Media & Nfinity Studios.`,
      `Window: ${formatReadableWindow(window.startsAt, window.endsAt, window.timezone)}`,
      `Auto-releases to MAYBE at: ${expiryLabel} (paused automatically if you are on a confirmed shoot).`,
      ``,
      `• Tap YES to lock both calendars permanently.`,
      `• Tap MAYBE or NO to reopen booking availability now (you can tap YES later to re-lock).`,
    ].join("\n"),
    start: { dateTime: window.startsAt, timeZone: window.timezone },
    end: { dateTime: window.endsAt, timeZone: window.timezone },
    transparency: "opaque",
    attendees: [
      {
        email: ADMIN_CALENDAR_EMAIL,
        responseStatus: "needsAction",
      },
    ],
    reminders: {
      useDefault: false,
      overrides: [{ method: "popup", minutes: 0 }],
    },
    extendedProperties: {
      private: {
        sovereign_source: "family_hold_review",
        external_event_id: ev.id,
        original_summary: title,
      },
    },
  };

  const res = await googleCalendarFetch(
    accessToken,
    `/calendars/primary/events?sendUpdates=all`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );

  if (!res.ok) {
    console.error("Failed to create review invite:", await res.text());
    return null;
  }

  const created = await res.json();
  return created.id || null;
}

async function patchReviewInviteState(
  accessToken: string,
  reviewEventId: string,
  state: "locked" | "maybe" | "conflict" | "time_updated",
  originalSummary: string,
  window?: { startsAt: string; endsAt: string; timezone: string },
): Promise<void> {
  const patchBody: Record<string, unknown> = {};

  if (window) {
    patchBody.start = { dateTime: window.startsAt, timeZone: window.timezone };
    patchBody.end = { dateTime: window.endsAt, timeZone: window.timezone };
  }

  if (state === "locked") {
    patchBody.summary = `[LOCKED] ${originalSummary}`;
    patchBody.transparency = "opaque";
    patchBody.colorId = "2"; // Sage Green
    patchBody.reminders = { useDefault: false, overrides: [] };
  } else if (state === "maybe") {
    patchBody.summary = `[MAYBE] ${originalSummary}`;
    patchBody.transparency = "transparent"; // Free on calendar; tap YES later to re-lock
    patchBody.colorId = "5"; // Banana Yellow
    patchBody.reminders = { useDefault: false, overrides: [] };
  } else if (state === "conflict") {
    patchBody.summary = `[CONFLICT - CLIENT BOOKED] ${originalSummary}`;
    patchBody.transparency = "opaque";
    patchBody.colorId = "11"; // Tomato Red
    patchBody.description =
      `ALERT: A confirmed client booking already holds this slot in SovereignEngine. ` +
      `Review your schedule before making changes.`;
    patchBody.reminders = {
      useDefault: false,
      overrides: [{ method: "popup", minutes: 0 }],
    };
  }

  const res = await googleCalendarFetch(
    accessToken,
    `/calendars/primary/events/${encodeURIComponent(reviewEventId)}?sendUpdates=none`,
    {
      method: "PATCH",
      body: JSON.stringify(patchBody),
    },
  );

  if (!res.ok) {
    console.error(`Failed to patch review invite ${reviewEventId} (${state}):`, await res.text());
  }
}

async function deleteReviewInvite(accessToken: string, reviewEventId: string): Promise<void> {
  const res = await googleCalendarFetch(
    accessToken,
    `/calendars/primary/events/${encodeURIComponent(reviewEventId)}?sendUpdates=all`,
    { method: "DELETE" },
  );
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    console.error(`Failed to delete review invite ${reviewEventId}:`, await res.text());
  }
}

// ---------------------------------------------------------------------------
// 4. Sync Mobile RSVP Responses (Yes / Maybe / No) & Auto-Released Maybe Events
// ---------------------------------------------------------------------------
async function syncReviewInviteResponses(
  supabase: SupabaseClient,
  accessToken: string,
): Promise<Record<string, unknown>> {
  const url =
    `/calendars/primary/events` +
    `?privateExtendedProperty=${encodeURIComponent("sovereign_source=family_hold_review")}` +
    `&singleEvents=true&maxResults=250` +
    `&timeMin=${encodeURIComponent(new Date(Date.now() - 24 * 3600_000).toISOString())}`;

  const res = await googleCalendarFetch(accessToken, url);
  if (!res.ok) {
    return { warning: `Could not list review invites: ${res.status}` };
  }

  const data = await res.json();
  const events: GoogleEvent[] = data.items || [];
  let sanctioned = 0;
  let releasedMaybe = 0;
  let conflicts = 0;

  for (const ev of events) {
    if (ev.status === "cancelled") continue;
    const externalEventId = ev.extendedProperties?.private?.external_event_id;
    if (!externalEventId) continue;

    const originalSummary =
      ev.extendedProperties?.private?.original_summary ||
      (ev.summary || "Family Event").replace(
        /^\[(REVIEW HOLD|LOCKED|MAYBE|CONFLICT - CLIENT BOOKED)\]\s*/i,
        "",
      );

    const adminAttendee = (ev.attendees || []).find(
      (a) => a.email?.toLowerCase() === ADMIN_CALENDAR_EMAIL.toLowerCase(),
    );
    const rsvp = adminAttendee?.responseStatus;
    if (!rsvp || rsvp === "needsAction") continue;

    const { data: existingBlocks } = await supabase
      .from("resource_blocks")
      .select("id, review_status")
      .eq("block_source", "family_calendar")
      .eq("external_event_id", externalEventId)
      .limit(1);

    const currentStatus = existingBlocks?.[0]?.review_status;

    if (rsvp === "accepted" && currentStatus !== "sanctioned" && currentStatus !== "conflict_client_booked") {
      const { data: outcomeData, error } = await supabase.rpc("review_family_hold", {
        p_external_event_id: externalEventId,
        p_decision: "sanction",
      });
      if (!error && outcomeData) {
        if (outcomeData.outcome === "conflict_client_booked") {
          conflicts++;
          await patchReviewInviteState(accessToken, ev.id, "conflict", originalSummary);
        } else {
          sanctioned++;
          await patchReviewInviteState(accessToken, ev.id, "locked", originalSummary);
        }
      }
    } else if (
      (rsvp === "tentative" || rsvp === "declined") &&
      currentStatus !== "manual_released_maybe" &&
      currentStatus !== "auto_released_maybe"
    ) {
      const decision = rsvp === "tentative" ? "maybe" : "release";
      const { error } = await supabase.rpc("review_family_hold", {
        p_external_event_id: externalEventId,
        p_decision: decision,
      });
      if (!error) {
        releasedMaybe++;
        await patchReviewInviteState(accessToken, ev.id, "maybe", originalSummary);
      }
    }
  }

  // Reconcile any holds auto-released by pg_cron (auto_released_maybe) onto their Google Calendar invite
  const { data: autoReleasedRows } = await supabase
    .from("resource_blocks")
    .select("external_event_id, summary, review_calendar_event_id")
    .eq("block_source", "family_calendar")
    .eq("review_status", "auto_released_maybe")
    .not("review_calendar_event_id", "is", null)
    .is("reason", null);

  const reconciledIds = new Set<string>();
  for (const row of autoReleasedRows || []) {
    if (!row.review_calendar_event_id || reconciledIds.has(row.external_event_id)) continue;
    reconciledIds.add(row.external_event_id);

    await patchReviewInviteState(
      accessToken,
      row.review_calendar_event_id,
      "maybe",
      row.summary || "Family Calendar Event",
    );

    await supabase
      .from("resource_blocks")
      .update({ reason: "calendar_synced_auto_maybe" })
      .eq("block_source", "family_calendar")
      .eq("external_event_id", row.external_event_id);
  }

  return {
    rsvp_sanctioned: sanctioned,
    rsvp_released_maybe: releasedMaybe,
    rsvp_conflicts: conflicts,
    cron_maybe_synced_to_gcal: reconciledIds.size,
  };
}

// ---------------------------------------------------------------------------
// 5. Incremental Sync for Wife's Shared Family Calendar
// ---------------------------------------------------------------------------
async function resolveTargetResourceIds(
  supabase: SupabaseClient,
  ownerResourceId: string,
): Promise<string[]> {
  const ids = new Set<string>([ownerResourceId]);

  const { data: deps } = await supabase
    .from("resource_dependencies")
    .select("source_resource_id, target_resource_id")
    .eq("is_active", true)
    .or(`source_resource_id.eq.${ownerResourceId},target_resource_id.eq.${ownerResourceId}`);

  for (const dep of deps || []) {
    ids.add(dep.source_resource_id);
    ids.add(dep.target_resource_id);
  }

  const { data: activeResources } = await supabase
    .from("resources")
    .select("id")
    .eq("is_active", true);

  for (const r of activeResources || []) {
    ids.add(r.id);
  }

  return Array.from(ids);
}

async function fetchIncrementalEvents(
  accessToken: string,
  calendarId: string,
  syncToken: string | null,
): Promise<{ events: GoogleEvent[]; nextSyncToken: string | null }> {
  const events: GoogleEvent[] = [];
  let pageToken: string | undefined = undefined;
  let nextSyncToken: string | null = null;
  let activeSyncToken = syncToken;

  while (true) {
    const params = new URLSearchParams({
      singleEvents: "true",
      maxResults: "250",
    });

    if (activeSyncToken) {
      params.set("syncToken", activeSyncToken);
    } else {
      params.set("timeMin", new Date(Date.now() - 24 * 3600_000).toISOString());
      params.set("timeMax", new Date(Date.now() + 180 * 24 * 3600_000).toISOString());
    }
    if (pageToken) {
      params.set("pageToken", pageToken);
    }

    const res = await googleCalendarFetch(
      accessToken,
      `/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
    );

    // 410 Gone means Google expired the syncToken -> perform clean full window sync
    if (res.status === 410 && activeSyncToken) {
      activeSyncToken = null;
      pageToken = undefined;
      events.length = 0;
      continue;
    }

    if (!res.ok) {
      throw new Error(
        `Google Calendar events.list failed for "${calendarId}" (${res.status}): ${await res.text()}`,
      );
    }

    const body = await res.json();
    if (Array.isArray(body.items)) {
      events.push(...body.items);
    }
    if (body.nextSyncToken) {
      nextSyncToken = body.nextSyncToken;
    }
    if (body.nextPageToken) {
      pageToken = body.nextPageToken;
    } else {
      break;
    }
  }

  return { events, nextSyncToken };
}

async function syncFamilyCalendar(
  supabase: SupabaseClient,
  accessToken: string,
  ownerResourceId: string,
  familyCalendarId: string,
): Promise<Record<string, unknown>> {
  const { data: channelRow } = await supabase
    .from("google_calendar_channels")
    .select("id, sync_token")
    .eq("google_calendar_id", familyCalendarId)
    .maybeSingle();

  const { events, nextSyncToken } = await fetchIncrementalEvents(
    accessToken,
    familyCalendarId,
    channelRow?.sync_token || null,
  );

  const targetResourceIds = await resolveTargetResourceIds(supabase, ownerResourceId);
  let createdCount = 0;
  let updatedCount = 0;
  let clearedCount = 0;

  for (const ev of events) {
    if (!ev.id) continue;
    if (ev.extendedProperties?.private?.sovereign_booking_id) continue;

    const { data: existingRows } = await supabase
      .from("resource_blocks")
      .select("id, resource_id, status, review_status, review_calendar_event_id")
      .eq("block_source", "family_calendar")
      .eq("external_event_id", ev.id);

    const isDeletedOrFree = ev.status === "cancelled" || ev.transparency === "transparent";

    // Rule: Deleted or marked "Free" -> immediately remove holds from NMC & Nfinity
    if (isDeletedOrFree) {
      if (existingRows && existingRows.length > 0) {
        const reviewEventId = existingRows.find((r) => r.review_calendar_event_id)?.review_calendar_event_id;
        await supabase
          .from("resource_blocks")
          .update({
            status: "cancelled",
            hold_expires_at: null,
            reviewed_at: new Date().toISOString(),
          })
          .eq("block_source", "family_calendar")
          .eq("external_event_id", ev.id);

        if (reviewEventId) {
          await deleteReviewInvite(accessToken, reviewEventId);
        }
        clearedCount++;
      }
      continue;
    }

    const window = parseEventWindow(ev);
    if (!window) continue;
    const blockedRange = `[${window.startsAt},${window.endsAt})`;
    const summary = ev.summary?.trim() || "Family Hold";

    if (existingRows && existingRows.length > 0) {
      const reviewEventId = existingRows.find((r) => r.review_calendar_event_id)?.review_calendar_event_id;
      await supabase
        .from("resource_blocks")
        .update({
          blocked_range: blockedRange,
          summary,
          timezone: window.timezone,
        })
        .eq("block_source", "family_calendar")
        .eq("external_event_id", ev.id);

      if (reviewEventId) {
        await patchReviewInviteState(accessToken, reviewEventId, "time_updated", summary, window);
      }
      updatedCount++;
      continue;
    }

    // Net-new Busy event -> insert pending_review holds across NMC & Nfinity
    const rowsToInsert = targetResourceIds.map((resourceId) => ({
      resource_id: resourceId,
      block_source: "family_calendar",
      status: "active",
      review_status: "pending_review",
      blocked_range: blockedRange,
      summary,
      external_event_id: ev.id,
      timezone: window.timezone,
    }));

    const { data: insertedRows, error: insertError } = await supabase
      .from("resource_blocks")
      .insert(rowsToInsert)
      .select("id, hold_expires_at");

    if (insertError) {
      console.error(`Failed inserting family hold for ${ev.id}:`, insertError);
      continue;
    }

    const holdExpiresAt = insertedRows?.[0]?.hold_expires_at || null;
    const reviewEventId = await createReviewInvite(accessToken, ev, window, holdExpiresAt);

    if (reviewEventId) {
      await supabase
        .from("resource_blocks")
        .update({ review_calendar_event_id: reviewEventId })
        .eq("block_source", "family_calendar")
        .eq("external_event_id", ev.id);
    }
    createdCount++;
  }

  if (nextSyncToken && channelRow?.id) {
    await supabase
      .from("google_calendar_channels")
      .update({ sync_token: nextSyncToken })
      .eq("id", channelRow.id);
  }

  return {
    calendar_id: familyCalendarId,
    events_scanned: events.length,
    holds_created: createdCount,
    holds_updated: updatedCount,
    holds_cleared_free_or_deleted: clearedCount,
  };
}

// ---------------------------------------------------------------------------
// 6. Standard Direct Resource Calendar Sync (Nnamdi Media & Nfinity Direct Blocks)
// ---------------------------------------------------------------------------
async function syncDirectResourceCalendar(
  supabase: SupabaseClient,
  accessToken: string,
  resource: { id: string; google_calendar_id: string },
): Promise<Record<string, unknown>> {
  const { data: channelRow } = await supabase
    .from("google_calendar_channels")
    .select("id, sync_token")
    .eq("google_calendar_id", resource.google_calendar_id)
    .maybeSingle();

  const { events, nextSyncToken } = await fetchIncrementalEvents(
    accessToken,
    resource.google_calendar_id,
    channelRow?.sync_token || null,
  );

  let upserted = 0;
  let cancelled = 0;

  for (const ev of events) {
    if (!ev.id) continue;
    const priv = ev.extendedProperties?.private || {};
    if (priv.sovereign_booking_id || priv.sovereign_source === "family_hold_review") {
      continue;
    }

    const isDeletedOrFree = ev.status === "cancelled" || ev.transparency === "transparent";
    if (isDeletedOrFree) {
      const { data: removed } = await supabase
        .from("resource_blocks")
        .update({ status: "cancelled" })
        .eq("resource_id", resource.id)
        .eq("block_source", "google_calendar")
        .eq("google_event_id", ev.id)
        .select("id");
      if (removed && removed.length > 0) cancelled++;
      continue;
    }

    const window = parseEventWindow(ev);
    if (!window) continue;
    const blockedRange = `[${window.startsAt},${window.endsAt})`;

    const { data: existing } = await supabase
      .from("resource_blocks")
      .select("id")
      .eq("resource_id", resource.id)
      .eq("block_source", "google_calendar")
      .eq("google_event_id", ev.id)
      .maybeSingle();

    if (existing?.id) {
      await supabase
        .from("resource_blocks")
        .update({
          status: "active",
          blocked_range: blockedRange,
          summary: ev.summary || "Calendar Block",
        })
        .eq("id", existing.id);
    } else {
      await supabase.from("resource_blocks").insert({
        resource_id: resource.id,
        block_source: "google_calendar",
        status: "active",
        review_status: "not_required",
        google_event_id: ev.id,
        blocked_range: blockedRange,
        summary: ev.summary || "Calendar Block",
      });
    }
    upserted++;
  }

  if (nextSyncToken && channelRow?.id) {
    await supabase
      .from("google_calendar_channels")
      .update({ sync_token: nextSyncToken })
      .eq("id", channelRow.id);
  }

  return {
    resource_id: resource.id,
    direct_blocks_upserted: upserted,
    direct_blocks_cancelled: cancelled,
  };
}

// ---------------------------------------------------------------------------
// 7. HTTP Entrypoint
// ---------------------------------------------------------------------------
serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const resourceState = req.headers.get("x-goog-resource-state");
    if (resourceState === "sync") {
      return new Response(JSON.stringify({ ok: true, handshake: "sync_acknowledged" }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const accessToken = await getGoogleAccessToken();

    const rsvpSummary = await syncReviewInviteResponses(supabase, accessToken);

    const { data: resources, error: resErr } = await supabase
      .from("resources")
      .select("id, name, google_calendar_id, metadata")
      .eq("is_active", true);

    if (resErr) throw resErr;

    const familyResults: Record<string, unknown>[] = [];
    const directResults: Record<string, unknown>[] = [];
    const syncedFamilyIds = new Set<string>();

    for (const res of resources || []) {
      const familyCalendars: Array<FamilyCalendarConfig | string> = res.metadata?.family_calendars || [];
      for (const entry of familyCalendars) {
        const fcId = typeof entry === "string" ? entry : entry?.calendar_id;
        if (!fcId || fcId === "HER_CALENDAR_ID@gmail.com" || syncedFamilyIds.has(fcId)) continue;
        syncedFamilyIds.add(fcId);
        familyResults.push(await syncFamilyCalendar(supabase, accessToken, res.id, fcId));
      }

      if (res.google_calendar_id && !syncedFamilyIds.has(res.google_calendar_id)) {
        directResults.push(
          await syncDirectResourceCalendar(supabase, accessToken, {
            id: res.id,
            google_calendar_id: res.google_calendar_id,
          }),
        );
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        rsvp_reconciliation: rsvpSummary,
        family_calendars: familyResults,
        direct_calendars: directResults,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (err) {
    console.error("gcal-inbound-sync error:", err);
    return new Response(
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
});