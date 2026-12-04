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
  transparency?: string;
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

interface ResourceRow {
  id: string;
  name: string;
  google_calendar_id: string | null;
  metadata: Record<string, unknown> | null;
}

interface MirroredCalendarRef {
  resource_id: string;
  google_calendar_id: string;
  event_id: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeTimeZone(rawTz?: string): string {
  if (!rawTz) return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: rawTz });
    return rawTz;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

// Schedules a Google Calendar mobile popup reminder ~60 seconds from now (max API offset = 40,320 min / 28 days)
function computeImmediatePopupMinutes(startsAtIso: string): { minutes: number; immediate: boolean } {
  const diffMinutes = Math.floor((new Date(startsAtIso).getTime() - Date.now()) / 60_000);
  if (diffMinutes <= 1) return { minutes: 0, immediate: true };
  if (diffMinutes <= 40_320) return { minutes: diffMinutes - 1, immediate: true };
  return { minutes: 1440, immediate: false };
}

async function googleCalendarFetch(
  accessToken: string,
  path: string,
  init: RequestInit = {},
  attempt = 0,
): Promise<Response> {
  const res = await fetch(`https://www.googleapis.com/calendar/v3${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });

  if ((res.status === 429 || res.status === 403) && attempt < 4) {
    const bodyText = await res.clone().text();
    if (
      res.status === 429 ||
      bodyText.includes("rateLimitExceeded") ||
      bodyText.includes("userRateLimitExceeded")
    ) {
      await sleep(500 * Math.pow(2, attempt));
      return googleCalendarFetch(accessToken, path, init, attempt + 1);
    }
  }

  return res;
}

function parseEventWindow(ev: GoogleEvent): { startsAt: string; endsAt: string; timezone: string } | null {
  if (!ev.start || !ev.end) return null;
  const tz = normalizeTimeZone(ev.start.timeZone);

  if (ev.start.dateTime && ev.end.dateTime) {
    return {
      startsAt: new Date(ev.start.dateTime).toISOString(),
      endsAt: new Date(ev.end.dateTime).toISOString(),
      timezone: tz,
    };
  }

  if (ev.start.date && ev.end.date) {
    return {
      startsAt: `${ev.start.date}T00:00:00-05:00`,
      endsAt: `${ev.end.date}T00:00:00-05:00`,
      timezone: tz,
    };
  }

  return null;
}

function parseTstzRange(
  rangeStr: string,
  tz = DEFAULT_TIMEZONE,
): { startsAt: string; endsAt: string; timezone: string } | null {
  const cleaned = rangeStr.replace(/^[\[\(]|[\]\)]$/g, "");
  const parts = cleaned.split(",").map((s) => s.replace(/^"|"$/g, "").trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const start = new Date(parts[0]);
  const end = new Date(parts[1]);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) return null;
  return {
    startsAt: start.toISOString(),
    endsAt: end.toISOString(),
    timezone: normalizeTimeZone(tz),
  };
}

function formatReadableWindow(startsAtIso: string, endsAtIso: string, tz = DEFAULT_TIMEZONE): string {
  const safeTz = normalizeTimeZone(tz);
  const start = new Date(startsAtIso);
  const end = new Date(endsAtIso);
  const dateFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTz,
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const timeFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTz,
    hour: "numeric",
    minute: "2-digit",
  });
  return `${dateFmt.format(start)} • ${timeFmt.format(start)} – ${timeFmt.format(end)}`;
}

// ---------------------------------------------------------------------------
// Idempotent Lookup & Deduplication Helper on Google Calendar
// ---------------------------------------------------------------------------
async function findAndDedupeCalendarEvents(
  accessToken: string,
  calendarId: string,
  sourceTag: string,
  externalEventId: string,
): Promise<{ canonicalEventId: string | null; duplicatesRemoved: number }> {
  const query =
    `/calendars/${encodeURIComponent(calendarId)}/events` +
    `?privateExtendedProperty=${encodeURIComponent(`sovereign_source=${sourceTag}`)}` +
    `&privateExtendedProperty=${encodeURIComponent(`external_event_id=${externalEventId}`)}` +
    `&showDeleted=false&singleEvents=true&maxResults=50`;

  const res = await googleCalendarFetch(accessToken, query);
  if (!res.ok) {
    return { canonicalEventId: null, duplicatesRemoved: 0 };
  }

  const data = await res.json();
  const activeItems = ((data.items || []) as GoogleEvent[]).filter((e) => e.status !== "cancelled");
  if (activeItems.length === 0) {
    return { canonicalEventId: null, duplicatesRemoved: 0 };
  }

  const canonicalEventId = activeItems[0].id;
  let duplicatesRemoved = 0;

  for (const dup of activeItems.slice(1)) {
    const delRes = await googleCalendarFetch(
      accessToken,
      `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(dup.id)}?sendUpdates=none`,
      { method: "DELETE" },
    );
    if (delRes.ok || delRes.status === 404 || delRes.status === 410) {
      duplicatesRemoved++;
    }
  }

  return { canonicalEventId, duplicatesRemoved };
}

// ---------------------------------------------------------------------------
// Direct Google Calendar Mirroring (Nfinity Studios & Linked Calendars)
// ---------------------------------------------------------------------------
async function upsertMirroredStudioEvents(
  accessToken: string,
  targetResources: ResourceRow[],
  externalEventId: string,
  summary: string,
  window: { startsAt: string; endsAt: string; timezone: string },
  existingRefs: MirroredCalendarRef[],
  isMaybe = false,
): Promise<{ refs: MirroredCalendarRef[]; duplicatesRemoved: number; errors: string[] }> {
  const updatedRefs: MirroredCalendarRef[] = [];
  const errors: string[] = [];
  let totalDuplicatesRemoved = 0;

  for (const res of targetResources) {
    if (!res.google_calendar_id || res.google_calendar_id.toLowerCase() === ADMIN_CALENDAR_EMAIL.toLowerCase()) {
      continue;
    }

    const dedupe = await findAndDedupeCalendarEvents(
      accessToken,
      res.google_calendar_id,
      "family_calendar_mirror",
      externalEventId,
    );
    totalDuplicatesRemoved += dedupe.duplicatesRemoved;

    const existingId =
      dedupe.canonicalEventId ||
      existingRefs.find((r) => r.google_calendar_id === res.google_calendar_id)?.event_id ||
      null;

    const safeTz = normalizeTimeZone(window.timezone);
    const body = {
      summary: isMaybe ? `[MAYBE - FAMILY] ${summary}` : `[FAMILY HOLD] ${summary}`,
      description: `Mirrored automatically from Family Calendar via SovereignEngine (${formatReadableWindow(window.startsAt, window.endsAt, safeTz)}).`,
      start: { dateTime: window.startsAt, timeZone: safeTz },
      end: { dateTime: window.endsAt, timeZone: safeTz },
      transparency: isMaybe ? "transparent" : "opaque",
      colorId: isMaybe ? "5" : "6",
      reminders: { useDefault: false, overrides: [] },
      extendedProperties: {
        private: {
          sovereign_source: "family_calendar_mirror",
          external_event_id: externalEventId,
        },
      },
    };

    if (existingId) {
      const patchRes = await googleCalendarFetch(
        accessToken,
        `/calendars/${encodeURIComponent(res.google_calendar_id)}/events/${encodeURIComponent(existingId)}?sendUpdates=none`,
        { method: "PATCH", body: JSON.stringify(body) },
      );
      if (patchRes.ok) {
        updatedRefs.push({
          resource_id: res.id,
          google_calendar_id: res.google_calendar_id,
          event_id: existingId,
        });
        await sleep(150);
        continue;
      }
    }

    const createRes = await googleCalendarFetch(
      accessToken,
      `/calendars/${encodeURIComponent(res.google_calendar_id)}/events?sendUpdates=none`,
      { method: "POST", body: JSON.stringify(body) },
    );

    if (createRes.ok) {
      const created = await createRes.json();
      if (created.id) {
        updatedRefs.push({
          resource_id: res.id,
          google_calendar_id: res.google_calendar_id,
          event_id: created.id,
        });
      }
    } else {
      const errDetail = await createRes.text();
      console.error(`Failed mirroring event "${summary}" (${externalEventId}) to ${res.name}:`, errDetail);
      errors.push(`${summary} (${externalEventId}) -> ${res.name}: ${createRes.status} ${errDetail}`);
    }

    await sleep(150);
  }

  return { refs: updatedRefs, duplicatesRemoved: totalDuplicatesRemoved, errors };
}

async function deleteMirroredStudioEvents(
  accessToken: string,
  refs: MirroredCalendarRef[],
  targetResources?: ResourceRow[],
  externalEventId?: string,
): Promise<void> {
  const deletedIds = new Set<string>();

  for (const ref of refs) {
    if (!ref.google_calendar_id || !ref.event_id) continue;
    deletedIds.add(ref.event_id);
    await googleCalendarFetch(
      accessToken,
      `/calendars/${encodeURIComponent(ref.google_calendar_id)}/events/${encodeURIComponent(ref.event_id)}?sendUpdates=none`,
      { method: "DELETE" },
    ).catch(() => {});
  }

  if (targetResources && externalEventId) {
    for (const res of targetResources) {
      if (!res.google_calendar_id || res.google_calendar_id.toLowerCase() === ADMIN_CALENDAR_EMAIL.toLowerCase()) {
        continue;
      }
      const dedupe = await findAndDedupeCalendarEvents(
        accessToken,
        res.google_calendar_id,
        "family_calendar_mirror",
        externalEventId,
      );
      if (dedupe.canonicalEventId && !deletedIds.has(dedupe.canonicalEventId)) {
        await googleCalendarFetch(
          accessToken,
          `/calendars/${encodeURIComponent(res.google_calendar_id)}/events/${encodeURIComponent(dedupe.canonicalEventId)}?sendUpdates=none`,
          { method: "DELETE" },
        ).catch(() => {});
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Idempotent Review Event on Charles's Primary Calendar (Mobile Push + RSVP)
// ---------------------------------------------------------------------------
async function ensureReviewEvent(
  accessToken: string,
  externalEventId: string,
  rawSummary: string,
  window: { startsAt: string; endsAt: string; timezone: string },
  holdExpiresAt: string | null,
  forceImmediatePush = false,
): Promise<{ eventId: string | null; duplicatesRemoved: number; popupMinutes: number; immediatePush: boolean }> {
  const dedupe = await findAndDedupeCalendarEvents(
    accessToken,
    ADMIN_CALENDAR_EMAIL,
    "family_hold_review",
    externalEventId,
  );

  const safeTz = normalizeTimeZone(window.timezone);
  const title = rawSummary.trim() || "Family Calendar Event";
  const popup = computeImmediatePopupMinutes(window.startsAt);

  if (dedupe.canonicalEventId) {
    if (forceImmediatePush) {
      await googleCalendarFetch(
        accessToken,
        `/calendars/${encodeURIComponent(ADMIN_CALENDAR_EMAIL)}/events/${encodeURIComponent(dedupe.canonicalEventId)}?sendUpdates=none`,
        {
          method: "PATCH",
          body: JSON.stringify({
            summary: `[REVIEW HOLD] ${title}`,
            transparency: "opaque",
            attendees: [
              {
                email: ADMIN_CALENDAR_EMAIL,
                responseStatus: "needsAction",
              },
            ],
            reminders: {
              useDefault: false,
              overrides: [{ method: "popup", minutes: popup.minutes }],
            },
          }),
        },
      ).catch(() => {});
    }
    return {
      eventId: dedupe.canonicalEventId,
      duplicatesRemoved: dedupe.duplicatesRemoved,
      popupMinutes: popup.minutes,
      immediatePush: popup.immediate,
    };
  }

  const expiryLabel = holdExpiresAt
    ? new Intl.DateTimeFormat("en-US", {
        timeZone: safeTz,
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(new Date(holdExpiresAt))
    : "4 hours";

  const payload = {
    summary: `[REVIEW HOLD] ${title}`,
    description: [
      `Family calendar hold mirrored across Charles Nnamdi & Nfinity Studios.`,
      `Window: ${formatReadableWindow(window.startsAt, window.endsAt, safeTz)}`,
      `Auto-releases to MAYBE at: ${expiryLabel} (paused automatically if you are on a confirmed shoot).`,
      ``,
      `• Set Going to YES to lock both calendars permanently.`,
      `• Set Going to MAYBE or NO to reopen availability now.`,
    ].join("\n"),
    start: { dateTime: window.startsAt, timeZone: safeTz },
    end: { dateTime: window.endsAt, timeZone: safeTz },
    transparency: "opaque",
    attendees: [
      {
        email: ADMIN_CALENDAR_EMAIL,
        responseStatus: "needsAction",
      },
    ],
    reminders: {
      useDefault: false,
      overrides: [{ method: "popup", minutes: popup.minutes }],
    },
    extendedProperties: {
      private: {
        sovereign_source: "family_hold_review",
        external_event_id: externalEventId,
        original_summary: title,
      },
    },
  };

  const res = await googleCalendarFetch(
    accessToken,
    `/calendars/${encodeURIComponent(ADMIN_CALENDAR_EMAIL)}/events?sendUpdates=none`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );

  if (!res.ok) {
    console.error("Failed to create review event:", await res.text());
    return {
      eventId: null,
      duplicatesRemoved: dedupe.duplicatesRemoved,
      popupMinutes: popup.minutes,
      immediatePush: popup.immediate,
    };
  }

  const created = await res.json();
  return {
    eventId: created.id || null,
    duplicatesRemoved: dedupe.duplicatesRemoved,
    popupMinutes: popup.minutes,
    immediatePush: popup.immediate,
  };
}

async function patchReviewEventState(
  accessToken: string,
  reviewEventId: string,
  state: "locked" | "maybe" | "conflict" | "time_updated",
  originalSummary: string,
  window?: { startsAt: string; endsAt: string; timezone: string },
): Promise<void> {
  const patchBody: Record<string, unknown> = {};

  if (window) {
    const safeTz = normalizeTimeZone(window.timezone);
    patchBody.start = { dateTime: window.startsAt, timeZone: safeTz };
    patchBody.end = { dateTime: window.endsAt, timeZone: safeTz };
  }

  if (state === "locked") {
    patchBody.summary = `[LOCKED] ${originalSummary}`;
    patchBody.transparency = "opaque";
    patchBody.colorId = "2";
    patchBody.reminders = { useDefault: false, overrides: [] };
  } else if (state === "maybe") {
    patchBody.summary = `[MAYBE] ${originalSummary}`;
    patchBody.transparency = "transparent";
    patchBody.colorId = "5";
    patchBody.reminders = { useDefault: false, overrides: [] };
  } else if (state === "conflict") {
    patchBody.summary = `[CONFLICT - CLIENT BOOKED] ${originalSummary}`;
    patchBody.transparency = "opaque";
    patchBody.colorId = "11";
    patchBody.description =
      `ALERT: A confirmed client booking already holds this slot in SovereignEngine. ` +
      `Review your schedule before making changes.`;
    patchBody.reminders = {
      useDefault: false,
      overrides: [{ method: "popup", minutes: 0 }],
    };
  }

  await googleCalendarFetch(
    accessToken,
    `/calendars/${encodeURIComponent(ADMIN_CALENDAR_EMAIL)}/events/${encodeURIComponent(reviewEventId)}?sendUpdates=none`,
    {
      method: "PATCH",
      body: JSON.stringify(patchBody),
    },
  ).catch(() => {});
}

async function deleteReviewEvent(
  accessToken: string,
  reviewEventId: string | null | undefined,
  externalEventId: string,
): Promise<void> {
  if (reviewEventId) {
    await googleCalendarFetch(
      accessToken,
      `/calendars/${encodeURIComponent(ADMIN_CALENDAR_EMAIL)}/events/${encodeURIComponent(reviewEventId)}?sendUpdates=none`,
      { method: "DELETE" },
    ).catch(() => {});
  }
  const dedupe = await findAndDedupeCalendarEvents(
    accessToken,
    ADMIN_CALENDAR_EMAIL,
    "family_hold_review",
    externalEventId,
  );
  if (dedupe.canonicalEventId) {
    await googleCalendarFetch(
      accessToken,
      `/calendars/${encodeURIComponent(ADMIN_CALENDAR_EMAIL)}/events/${encodeURIComponent(dedupe.canonicalEventId)}?sendUpdates=none`,
      { method: "DELETE" },
    ).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Fire Mobile Push Notifications Now for Pending [REVIEW HOLD] Events
// ---------------------------------------------------------------------------
async function triggerPendingHoldNotifications(
  supabase: SupabaseClient,
  accessToken: string,
): Promise<Record<string, unknown>> {
  const { data: rows, error } = await supabase
    .from("resource_blocks")
    .select("external_event_id, summary, blocked_range, timezone, hold_expires_at, review_status")
    .eq("block_source", "family_calendar")
    .eq("status", "active")
    .in("review_status", ["pending_review", "auto_released_maybe"])
    .order("blocked_range", { ascending: true });

  if (error) throw error;

  const seen = new Set<string>();
  const notified: Array<Record<string, unknown>> = [];

  for (const row of rows || []) {
    if (!row.external_event_id || seen.has(row.external_event_id)) continue;
    seen.add(row.external_event_id);

    // Re-arm pending_review with a fresh 4-hour window if testing an auto-released hold
    if (row.review_status === "auto_released_maybe") {
      await supabase
        .from("resource_blocks")
        .update({
          status: "active",
          review_status: "pending_review",
          hold_expires_at: new Date(Date.now() + 4 * 3600_000).toISOString(),
          reason: null,
        })
        .eq("block_source", "family_calendar")
        .eq("external_event_id", row.external_event_id);
    }

    const window = parseTstzRange(row.blocked_range, row.timezone || DEFAULT_TIMEZONE);
    if (!window) continue;

    const review = await ensureReviewEvent(
      accessToken,
      row.external_event_id,
      row.summary || "Family Hold",
      window,
      row.hold_expires_at,
      true,
    );

    if (review.eventId) {
      await supabase
        .from("resource_blocks")
        .update({ review_calendar_event_id: review.eventId })
        .eq("block_source", "family_calendar")
        .eq("external_event_id", row.external_event_id);
    }

    notified.push({
      external_event_id: row.external_event_id,
      summary: row.summary || "Family Hold",
      window_est: formatReadableWindow(window.startsAt, window.endsAt, window.timezone),
      review_event_id: review.eventId,
      popup_offset_minutes: review.popupMinutes,
      push_delivery: review.immediatePush
        ? "Scheduled (~60 seconds to dm@charlesnnamdi.com mobile app)"
        : "Event is >28 days out (scheduled 24h before event start)",
    });

    await sleep(150);
  }

  return {
    total_pending_holds_notified: notified.length,
    events: notified,
  };
}

// ---------------------------------------------------------------------------
// Reconcile Mobile Responses & Cron Auto-Maybe Releases
// ---------------------------------------------------------------------------
async function syncReviewInviteResponses(
  supabase: SupabaseClient,
  accessToken: string,
  allResources: ResourceRow[],
): Promise<Record<string, unknown>> {
  const url =
    `/calendars/${encodeURIComponent(ADMIN_CALENDAR_EMAIL)}/events` +
    `?privateExtendedProperty=${encodeURIComponent("sovereign_source=family_hold_review")}` +
    `&singleEvents=true&maxResults=250` +
    `&timeMin=${encodeURIComponent(new Date(Date.now() - 24 * 3600_000).toISOString())}`;

  const res = await googleCalendarFetch(accessToken, url);
  if (!res.ok) {
    return { warning: `Could not list review events: ${res.status}` };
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
      .select("id, review_status, summary, mirrored_calendar_events")
      .eq("block_source", "family_calendar")
      .eq("external_event_id", externalEventId)
      .limit(1);

    const block = existingBlocks?.[0];
    if (!block) continue;

    if (rsvp === "accepted" && block.review_status !== "sanctioned" && block.review_status !== "conflict_client_booked") {
      const { data: outcomeData, error } = await supabase.rpc("review_family_hold", {
        p_external_event_id: externalEventId,
        p_decision: "sanction",
      });
      if (!error && outcomeData) {
        if (outcomeData.outcome === "conflict_client_booked") {
          conflicts++;
          await patchReviewEventState(accessToken, ev.id, "conflict", originalSummary);
        } else {
          sanctioned++;
          await patchReviewEventState(accessToken, ev.id, "locked", originalSummary);
          const window = parseEventWindow(ev);
          if (window) {
            await upsertMirroredStudioEvents(
              accessToken,
              allResources,
              externalEventId,
              originalSummary,
              window,
              (block.mirrored_calendar_events as MirroredCalendarRef[]) || [],
              false,
            );
          }
        }
      }
    } else if (
      (rsvp === "tentative" || rsvp === "declined") &&
      block.review_status !== "manual_released_maybe" &&
      block.review_status !== "auto_released_maybe"
    ) {
      const decision = rsvp === "tentative" ? "maybe" : "release";
      const { error } = await supabase.rpc("review_family_hold", {
        p_external_event_id: externalEventId,
        p_decision: decision,
      });
      if (!error) {
        releasedMaybe++;
        await patchReviewEventState(accessToken, ev.id, "maybe", originalSummary);
        const window = parseEventWindow(ev);
        if (window) {
          await upsertMirroredStudioEvents(
            accessToken,
            allResources,
            externalEventId,
            originalSummary,
            window,
            (block.mirrored_calendar_events as MirroredCalendarRef[]) || [],
            true,
          );
        }
      }
    }
  }

  const { data: autoReleasedRows } = await supabase
    .from("resource_blocks")
    .select("external_event_id, summary, review_calendar_event_id, mirrored_calendar_events")
    .eq("block_source", "family_calendar")
    .eq("review_status", "auto_released_maybe")
    .is("reason", null);

  const reconciledIds = new Set<string>();
  for (const row of autoReleasedRows || []) {
    if (reconciledIds.has(row.external_event_id)) continue;
    reconciledIds.add(row.external_event_id);

    if (row.review_calendar_event_id) {
      await patchReviewEventState(
        accessToken,
        row.review_calendar_event_id,
        "maybe",
        row.summary || "Family Calendar Event",
      );
    }

    const refs = (row.mirrored_calendar_events as MirroredCalendarRef[]) || [];
    for (const ref of refs) {
      await googleCalendarFetch(
        accessToken,
        `/calendars/${encodeURIComponent(ref.google_calendar_id)}/events/${encodeURIComponent(ref.event_id)}?sendUpdates=none`,
        {
          method: "PATCH",
          body: JSON.stringify({
            summary: `[MAYBE - FAMILY] ${row.summary || "Family Hold"}`,
            transparency: "transparent",
            colorId: "5",
          }),
        },
      ).catch(() => {});
    }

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
// Register & Renew Push Notification Channels
// ---------------------------------------------------------------------------
async function registerAllCalendarWatches(
  supabase: SupabaseClient,
  accessToken: string,
  allResources: ResourceRow[],
): Promise<Record<string, unknown>> {
  const webhookAddress = `${SUPABASE_URL}/functions/v1/gcal-inbound-sync`;
  const targets: Array<{ resource_id: string; calendar_id: string }> = [];
  const seen = new Set<string>();

  for (const res of allResources) {
    if (res.google_calendar_id && !seen.has(res.google_calendar_id)) {
      seen.add(res.google_calendar_id);
      targets.push({ resource_id: res.id, calendar_id: res.google_calendar_id });
    }
    const familyList = Array.isArray(res.metadata?.family_calendars)
      ? (res.metadata!.family_calendars as Array<{ calendar_id?: string } | string>)
      : [];
    for (const entry of familyList) {
      const calId = typeof entry === "string" ? entry : entry?.calendar_id;
      if (calId && calId !== "HER_CALENDAR_ID@gmail.com" && !seen.has(calId)) {
        seen.add(calId);
        targets.push({ resource_id: res.id, calendar_id: calId });
      }
    }
  }

  const results: Record<string, unknown>[] = [];
  const threeDaysFromNow = Date.now() + 3 * 24 * 3600_000;

  for (const t of targets) {
    const { data: existing } = await supabase
      .from("google_calendar_channels")
      .select("id, channel_id, google_resource_id, expires_at")
      .eq("google_calendar_id", t.calendar_id)
      .maybeSingle();

    const expiresMs = existing?.expires_at ? new Date(existing.expires_at).getTime() : 0;
    if (existing?.id && expiresMs > threeDaysFromNow) {
      results.push({
        calendar_id: t.calendar_id,
        status: "valid",
        expires_at: existing.expires_at,
      });
      continue;
    }

    if (existing?.channel_id && existing?.google_resource_id) {
      await googleCalendarFetch(accessToken, `/channels/stop`, {
        method: "POST",
        body: JSON.stringify({
          id: existing.channel_id,
          resourceId: existing.google_resource_id,
        }),
      }).catch(() => {});
    }

    const newChannelId = crypto.randomUUID();
    const watchRes = await googleCalendarFetch(
      accessToken,
      `/calendars/${encodeURIComponent(t.calendar_id)}/events/watch`,
      {
        method: "POST",
        body: JSON.stringify({
          id: newChannelId,
          type: "web_hook",
          address: webhookAddress,
          params: { ttl: "2592000" },
        }),
      },
    );

    if (!watchRes.ok) {
      const errText = await watchRes.text();
      results.push({ calendar_id: t.calendar_id, status: "watch_failed", error: errText });
      continue;
    }

    const watchData = await watchRes.json();
    const expiresAtIso = watchData.expiration
      ? new Date(Number(watchData.expiration)).toISOString()
      : new Date(Date.now() + 7 * 24 * 3600_000).toISOString();

    if (existing?.id) {
      await supabase
        .from("google_calendar_channels")
        .update({
          channel_id: newChannelId,
          google_resource_id: watchData.resourceId || null,
          expires_at: expiresAtIso,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existing.id);
    } else {
      await supabase.from("google_calendar_channels").insert({
        resource_id: t.resource_id,
        google_calendar_id: t.calendar_id,
        channel_id: newChannelId,
        google_resource_id: watchData.resourceId || null,
        expires_at: expiresAtIso,
      });
    }

    results.push({
      calendar_id: t.calendar_id,
      status: "registered",
      channel_id: newChannelId,
      expires_at: expiresAtIso,
    });
  }

  return { channels: results };
}

// ---------------------------------------------------------------------------
// Fetch Events (365-day horizon when fullAudit = true or no syncToken)
// ---------------------------------------------------------------------------
async function fetchCalendarEvents(
  accessToken: string,
  calendarId: string,
  syncToken: string | null,
  fullAudit = false,
): Promise<{ events: GoogleEvent[]; nextSyncToken: string | null }> {
  const events: GoogleEvent[] = [];
  let pageToken: string | undefined = undefined;
  let nextSyncToken: string | null = null;
  let activeSyncToken = fullAudit ? null : syncToken;

  while (true) {
    const params = new URLSearchParams({
      singleEvents: "true",
      maxResults: "250",
    });

    if (activeSyncToken) {
      params.set("syncToken", activeSyncToken);
    } else {
      params.set("timeMin", new Date(Date.now() - 24 * 3600_000).toISOString());
      params.set("timeMax", new Date(Date.now() + 365 * 24 * 3600_000).toISOString());
    }
    if (pageToken) {
      params.set("pageToken", pageToken);
    }

    const res = await googleCalendarFetch(
      accessToken,
      `/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
    );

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

// ---------------------------------------------------------------------------
// Sync & Deduplicate Shared Family Calendar -> Nfinity & Charles
// ---------------------------------------------------------------------------
async function syncFamilyCalendar(
  supabase: SupabaseClient,
  accessToken: string,
  familyCalendarId: string,
  allResources: ResourceRow[],
  fullAudit = false,
): Promise<Record<string, unknown>> {
  const { data: channelRow } = await supabase
    .from("google_calendar_channels")
    .select("id, sync_token")
    .eq("google_calendar_id", familyCalendarId)
    .maybeSingle();

  const { events, nextSyncToken } = await fetchCalendarEvents(
    accessToken,
    familyCalendarId,
    channelRow?.sync_token || null,
    fullAudit,
  );

  const targetResourceIds = allResources.map((r) => r.id);
  let createdCount = 0;
  let updatedCount = 0;
  let clearedCount = 0;
  let duplicatesPurged = 0;
  const mirrorErrors: string[] = [];
  const skippedFreeManifest: Array<Record<string, unknown>> = [];
  const activeManifest: Array<Record<string, unknown>> = [];

  for (const ev of events) {
    if (!ev.id) continue;
    const priv = ev.extendedProperties?.private || {};
    if (priv.sovereign_booking_id || priv.sovereign_source) continue;

    const { data: existingRows } = await supabase
      .from("resource_blocks")
      .select("id, resource_id, status, review_status, review_calendar_event_id, mirrored_calendar_events")
      .eq("block_source", "family_calendar")
      .eq("external_event_id", ev.id);

    const isDeletedOrFree = ev.status === "cancelled" || ev.transparency === "transparent";

    if (isDeletedOrFree) {
      if (existingRows && existingRows.length > 0) {
        const reviewEventId = existingRows.find((r) => r.review_calendar_event_id)?.review_calendar_event_id;
        const mirroredRefs = (existingRows[0]?.mirrored_calendar_events as MirroredCalendarRef[]) || [];

        await supabase
          .from("resource_blocks")
          .update({
            status: "cancelled",
            hold_expires_at: null,
            reviewed_at: new Date().toISOString(),
          })
          .eq("block_source", "family_calendar")
          .eq("external_event_id", ev.id);

        await deleteReviewEvent(accessToken, reviewEventId, ev.id);
        await deleteMirroredStudioEvents(accessToken, mirroredRefs, allResources, ev.id);
        clearedCount++;
      } else if (ev.status !== "cancelled") {
        skippedFreeManifest.push({
          external_event_id: ev.id,
          summary: ev.summary || "(Untitled)",
          start: ev.start?.dateTime || ev.start?.date || null,
          end: ev.end?.dateTime || ev.end?.date || null,
          reason: "Marked Free (transparent) in Google Calendar",
        });
      }
      continue;
    }

    const window = parseEventWindow(ev);
    if (!window) continue;
    const blockedRange = `[${window.startsAt},${window.endsAt})`;
    const summary = ev.summary?.trim() || "Family Hold";

    if (existingRows && existingRows.length > 0) {
      const existingRefs = (existingRows[0]?.mirrored_calendar_events as MirroredCalendarRef[]) || [];
      const isMaybe =
        existingRows[0]?.review_status === "auto_released_maybe" ||
        existingRows[0]?.review_status === "manual_released_maybe";

      const mirrorResult = await upsertMirroredStudioEvents(
        accessToken,
        allResources,
        ev.id,
        summary,
        window,
        existingRefs,
        isMaybe,
      );
      duplicatesPurged += mirrorResult.duplicatesRemoved;
      mirrorErrors.push(...mirrorResult.errors);

      const reviewResult = await ensureReviewEvent(accessToken, ev.id, summary, window, null, false);
      duplicatesPurged += reviewResult.duplicatesRemoved;

      if (reviewResult.eventId) {
        await patchReviewEventState(accessToken, reviewResult.eventId, "time_updated", summary, window);
      }

      await supabase
        .from("resource_blocks")
        .update({
          blocked_range: blockedRange,
          summary,
          timezone: window.timezone,
          mirrored_calendar_events: mirrorResult.refs,
          ...(reviewResult.eventId ? { review_calendar_event_id: reviewResult.eventId } : {}),
        })
        .eq("block_source", "family_calendar")
        .eq("external_event_id", ev.id);

      updatedCount++;
      activeManifest.push({
        external_event_id: ev.id,
        summary,
        starts_at: window.startsAt,
        ends_at: window.endsAt,
        review_status: existingRows[0]?.review_status,
        nfinity_events_linked: mirrorResult.refs.length,
        duplicates_purged: mirrorResult.duplicatesRemoved + reviewResult.duplicatesRemoved,
      });
      continue;
    }

    const mirrorResult = await upsertMirroredStudioEvents(
      accessToken,
      allResources,
      ev.id,
      summary,
      window,
      [],
      false,
    );
    duplicatesPurged += mirrorResult.duplicatesRemoved;
    mirrorErrors.push(...mirrorResult.errors);

    const rowsToInsert = targetResourceIds.map((resourceId) => ({
      resource_id: resourceId,
      block_source: "family_calendar",
      status: "active",
      review_status: "pending_review",
      blocked_range: blockedRange,
      summary,
      external_event_id: ev.id,
      timezone: window.timezone,
      mirrored_calendar_events: mirrorResult.refs,
    }));

    const { data: insertedRows, error: insertError } = await supabase
      .from("resource_blocks")
      .upsert(rowsToInsert, { onConflict: "resource_id,external_event_id", ignoreDuplicates: false })
      .select("id, hold_expires_at");

    if (insertError) {
      console.error(`Failed upserting family hold for ${ev.id}:`, insertError);
      continue;
    }

    const holdExpiresAt = insertedRows?.[0]?.hold_expires_at || null;
    const reviewResult = await ensureReviewEvent(accessToken, ev.id, summary, window, holdExpiresAt, false);
    duplicatesPurged += reviewResult.duplicatesRemoved;

    if (reviewResult.eventId) {
      await supabase
        .from("resource_blocks")
        .update({ review_calendar_event_id: reviewResult.eventId })
        .eq("block_source", "family_calendar")
        .eq("external_event_id", ev.id);
    }

    createdCount++;
    activeManifest.push({
      external_event_id: ev.id,
      summary,
      starts_at: window.startsAt,
      ends_at: window.endsAt,
      review_status: "pending_review",
      nfinity_events_linked: mirrorResult.refs.length,
    });
  }

  if (nextSyncToken && channelRow?.id) {
    await supabase
      .from("google_calendar_channels")
      .update({ sync_token: nextSyncToken, updated_at: new Date().toISOString() })
      .eq("id", channelRow.id);
  }

  return {
    calendar_id: familyCalendarId,
    scan_horizon_days: 365,
    events_scanned: events.length,
    holds_created: createdCount,
    holds_reconciled: updatedCount,
    holds_cleared_free_or_deleted: clearedCount,
    duplicate_calendar_events_purged: duplicatesPurged,
    skipped_free_events: skippedFreeManifest,
    ...(mirrorErrors.length > 0 ? { mirror_errors: mirrorErrors } : {}),
    ...(fullAudit ? { active_family_holds: activeManifest } : {}),
  };
}

// ---------------------------------------------------------------------------
// Direct Resource Calendar Sync
// ---------------------------------------------------------------------------
async function syncDirectResourceCalendar(
  supabase: SupabaseClient,
  accessToken: string,
  resource: ResourceRow,
): Promise<Record<string, unknown>> {
  if (!resource.google_calendar_id) {
    return { resource_id: resource.id, skipped: true };
  }

  const { data: channelRow } = await supabase
    .from("google_calendar_channels")
    .select("id, sync_token")
    .eq("google_calendar_id", resource.google_calendar_id)
    .maybeSingle();

  const { events, nextSyncToken } = await fetchCalendarEvents(
    accessToken,
    resource.google_calendar_id,
    channelRow?.sync_token || null,
    false,
  );

  let upserted = 0;
  let cancelled = 0;

  for (const ev of events) {
    if (!ev.id) continue;
    const priv = ev.extendedProperties?.private || {};
    if (priv.sovereign_booking_id || priv.sovereign_source) {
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
      .update({ sync_token: nextSyncToken, updated_at: new Date().toISOString() })
      .eq("id", channelRow.id);
  }

  return {
    resource_id: resource.id,
    direct_blocks_upserted: upserted,
    direct_blocks_cancelled: cancelled,
  };
}

// ---------------------------------------------------------------------------
// HTTP Entrypoint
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

    let payload: Record<string, unknown> = {};
    try {
      payload = await req.json();
    } catch {
      payload = {};
    }

    const fullAudit = payload.action === "audit_and_reconcile";
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const accessToken = await getGoogleAccessToken();

    const { data: resources, error: resErr } = await supabase
      .from("resources")
      .select("id, name, google_calendar_id, metadata")
      .eq("is_active", true);

    if (resErr) throw resErr;
    const allResources = (resources || []) as ResourceRow[];

    if (payload.action === "register_watches") {
      const watchSummary = await registerAllCalendarWatches(supabase, accessToken, allResources);
      return new Response(JSON.stringify({ ok: true, action: "register_watches", ...watchSummary }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (payload.action === "notify_pending_holds") {
      const notifySummary = await triggerPendingHoldNotifications(supabase, accessToken);
      return new Response(JSON.stringify({ ok: true, action: "notify_pending_holds", ...notifySummary }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const rsvpSummary = await syncReviewInviteResponses(supabase, accessToken, allResources);

    const familyResults: Record<string, unknown>[] = [];
    const directResults: Record<string, unknown>[] = [];
    const syncedFamilyIds = new Set<string>();

    for (const res of allResources) {
      const familyCalendars = Array.isArray(res.metadata?.family_calendars)
        ? (res.metadata!.family_calendars as Array<{ calendar_id?: string } | string>)
        : [];
      for (const entry of familyCalendars) {
        const fcId = typeof entry === "string" ? entry : entry?.calendar_id;
        if (!fcId || fcId === "HER_CALENDAR_ID@gmail.com" || syncedFamilyIds.has(fcId)) continue;
        syncedFamilyIds.add(fcId);
        familyResults.push(
          await syncFamilyCalendar(supabase, accessToken, fcId, allResources, fullAudit),
        );
      }

      if (res.google_calendar_id && !syncedFamilyIds.has(res.google_calendar_id)) {
        directResults.push(await syncDirectResourceCalendar(supabase, accessToken, res));
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        mode: fullAudit ? "audit_and_reconcile_365d" : "incremental_sync",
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