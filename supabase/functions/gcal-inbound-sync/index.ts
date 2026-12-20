/**
 * @purpose Bidirectional Google Calendar sync reconciling Family Calendar holds, direct resource blocks, and mobile RSVP states across NMC and Nfinity Studios.
 * @invariants Persists delta syncTokens on every scan; purges orphaned NMC/Nfinity mirror events on full/reset scans whenever a Family event is deleted.
 * @touches resources, resource_blocks, resource_dependencies, google_calendar_channels, Google Calendar v3 API
 */
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getGoogleAccessToken } from "../_shared/google-auth.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const DEFAULT_TIMEZONE = Deno.env.get("DEFAULT_TIMEZONE") || "America/New_York";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-goog-channel-id, x-goog-resource-state, x-goog-resource-id",
};

type HoldVisualState = "review" | "locked" | "maybe" | "no" | "conflict";

interface GoogleEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  transparency?: string;
  colorId?: string;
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

function resolveAdminCalendarId(allResources: ResourceRow[]): string {
  const familyOwner = allResources.find(
    (r) =>
      Array.isArray(r.metadata?.family_calendars) &&
      (r.metadata!.family_calendars as unknown[]).length > 0 &&
      Boolean(r.google_calendar_id),
  );
  if (familyOwner?.google_calendar_id) {
    return familyOwner.google_calendar_id;
  }

  const directUserCal = allResources.find(
    (r) => r.google_calendar_id && !r.google_calendar_id.endsWith("@group.calendar.google.com"),
  );
  if (directUserCal?.google_calendar_id) {
    return directUserCal.google_calendar_id;
  }

  return Deno.env.get("GOOGLE_SENDER_EMAIL") || "dm@charlesnnamdi.com";
}

function stripWorkflowPrefix(raw?: string): string {
  return (raw || "Family Calendar Event")
    .replace(
      /^\[(\?|!|0|X|REVIEW HOLD|LOCKED|MAYBE|MAYBE - FAMILY|FAMILY HOLD|CONFLICT - CLIENT BOOKED)\]\s*/i,
      "",
    )
    .trim();
}

function formatStateSummary(state: HoldVisualState, cleanTitle: string): string {
  switch (state) {
    case "review":
      return `[?] ${cleanTitle}`;
    case "locked":
      return `[!] ${cleanTitle}`;
    case "maybe":
      return `[0] ${cleanTitle}`;
    case "no":
      return `[X] ${cleanTitle}`;
    case "conflict":
      return `[CONFLICT - CLIENT BOOKED] ${cleanTitle}`;
  }
}

function stateFromReviewStatus(reviewStatus?: string | null): HoldVisualState {
  switch (reviewStatus) {
    case "sanctioned":
      return "locked";
    case "manual_released_maybe":
    case "auto_released_maybe":
      return "maybe";
    case "released":
      return "no";
    case "conflict_client_booked":
      return "conflict";
    default:
      return "review";
  }
}

function normalizeTimeZone(rawTz?: string): string {
  if (!rawTz) return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: rawTz });
    return rawTz;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

function localDateMidnightToIso(dateStr: string, rawTz?: string): string {
  const tz = normalizeTimeZone(rawTz);
  const probeUtc = new Date(`${dateStr}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    timeZoneName: "longOffset",
  }).formatToParts(probeUtc);
  const gmtPart = parts.find((p) => p.type === "timeZoneName")?.value || "GMT-05:00";
  const offsetMatch = gmtPart.match(/^GMT([+-]\d{2}:\d{2})$/);
  const offset = offsetMatch ? offsetMatch[1] : gmtPart === "GMT" ? "+00:00" : "-05:00";
  return `${dateStr}T00:00:00${offset}`;
}

function computeImmediatePopupMinutes(startsAtIso: string): { minutes: number; immediate: boolean } {
  const diffMinutes = Math.floor((new Date(startsAtIso).getTime() - Date.now()) / 60_000);
  if (diffMinutes <= 1) return { minutes: 0, immediate: true };
  if (diffMinutes <= 40_320) return { minutes: diffMinutes - 1, immediate: true };
  return { minutes: 1440, immediate: false };
}

function sameTimestamp(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  return new Date(a).getTime() === new Date(b).getTime();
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
      await sleep(600 * Math.pow(2, attempt));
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
      startsAt: new Date(localDateMidnightToIso(ev.start.date, tz)).toISOString(),
      endsAt: new Date(localDateMidnightToIso(ev.end.date, tz)).toISOString(),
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

async function resolveFamilyTargetResources(
  supabase: SupabaseClient,
  ownerResourceId: string,
  allResources: ResourceRow[],
): Promise<ResourceRow[]> {
  const linkedIds = new Set<string>([ownerResourceId]);

  const { data: deps } = await supabase
    .from("resource_dependencies")
    .select("source_resource_id, target_resource_id")
    .eq("is_active", true)
    .or(`source_resource_id.eq.${ownerResourceId},target_resource_id.eq.${ownerResourceId}`);

  for (const dep of deps || []) {
    if (dep.source_resource_id) linkedIds.add(dep.source_resource_id);
    if (dep.target_resource_id) linkedIds.add(dep.target_resource_id);
  }

  const scoped = allResources.filter((r) => linkedIds.has(r.id));
  return scoped.length > 0 ? scoped : allResources;
}

// ---------------------------------------------------------------------------
// Persist syncToken reliably even before push watch registration exists
// ---------------------------------------------------------------------------
async function persistCalendarSyncToken(
  supabase: SupabaseClient,
  resourceId: string,
  calendarId: string,
  existingChannelRowId: string | null | undefined,
  nextSyncToken: string | null,
): Promise<void> {
  if (!nextSyncToken) return;
  const nowIso = new Date().toISOString();

  if (existingChannelRowId) {
    await supabase
      .from("google_calendar_channels")
      .update({ sync_token: nextSyncToken, updated_at: nowIso })
      .eq("id", existingChannelRowId);
    return;
  }

  const { data: current } = await supabase
    .from("google_calendar_channels")
    .select("id")
    .eq("google_calendar_id", calendarId)
    .maybeSingle();

  if (current?.id) {
    await supabase
      .from("google_calendar_channels")
      .update({ sync_token: nextSyncToken, updated_at: nowIso })
      .eq("id", current.id);
  } else {
    // Seed channel row with expired watch timestamp so register_watches still registers a live webhook
    await supabase.from("google_calendar_channels").insert({
      resource_id: resourceId,
      google_calendar_id: calendarId,
      channel_id: crypto.randomUUID(),
      expires_at: new Date(0).toISOString(),
      sync_token: nextSyncToken,
      updated_at: nowIso,
    });
  }
}

// ---------------------------------------------------------------------------
// Single-Pass Bulk Prefetch & Deduplication Helper (1 GET per calendar)
// ---------------------------------------------------------------------------
async function prefetchTaggedEvents(
  accessToken: string,
  calendarId: string,
  sourceTag: string,
): Promise<{ byExternalId: Map<string, GoogleEvent>; duplicatesRemoved: number }> {
  const byExternalId = new Map<string, GoogleEvent>();
  let duplicatesRemoved = 0;
  let pageToken: string | undefined = undefined;

  while (true) {
    const params = new URLSearchParams({
      privateExtendedProperty: `sovereign_source=${sourceTag}`,
      showDeleted: "false",
      singleEvents: "true",
      maxResults: "250",
    });
    if (pageToken) params.set("pageToken", pageToken);

    const res = await googleCalendarFetch(
      accessToken,
      `/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
    );
    if (!res.ok) break;

    const data = await res.json();
    for (const item of (data.items || []) as GoogleEvent[]) {
      if (item.status === "cancelled") continue;
      const extId = item.extendedProperties?.private?.external_event_id;
      if (!extId) continue;

      if (!byExternalId.has(extId)) {
        byExternalId.set(extId, item);
      } else {
        const delRes = await googleCalendarFetch(
          accessToken,
          `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(item.id)}?sendUpdates=none`,
          { method: "DELETE" },
        );
        if (delRes.ok || delRes.status === 404 || delRes.status === 410) {
          duplicatesRemoved++;
        }
      }
    }

    if (data.nextPageToken) {
      pageToken = data.nextPageToken;
    } else {
      break;
    }
  }

  return { byExternalId, duplicatesRemoved };
}

// ---------------------------------------------------------------------------
// Direct Google Calendar Mirroring (Nfinity Studios) with No-Op PATCH Skip
// ---------------------------------------------------------------------------
async function upsertMirroredStudioEvents(
  accessToken: string,
  adminCalendarId: string,
  targetResources: ResourceRow[],
  externalEventId: string,
  rawSummary: string,
  window: { startsAt: string; endsAt: string; timezone: string },
  existingRefs: MirroredCalendarRef[],
  state: HoldVisualState = "review",
  prefetchedMirrors?: Map<string, Map<string, GoogleEvent>>,
): Promise<{ refs: MirroredCalendarRef[]; errors: string[] }> {
  const updatedRefs: MirroredCalendarRef[] = [];
  const errors: string[] = [];
  const cleanTitle = stripWorkflowPrefix(rawSummary);
  const targetSummary = formatStateSummary(state, cleanTitle);
  const isFree = state === "maybe" || state === "no";
  const targetTransparency = isFree ? "transparent" : "opaque";
  const colorMap: Record<HoldVisualState, string> = {
    review: "6",
    locked: "2",
    maybe: "5",
    no: "8",
    conflict: "11",
  };
  const targetColorId = colorMap[state];

  for (const res of targetResources) {
    if (!res.google_calendar_id || res.google_calendar_id.toLowerCase() === adminCalendarId.toLowerCase()) {
      continue;
    }

    const liveEvent = prefetchedMirrors?.get(res.google_calendar_id)?.get(externalEventId);
    const existingId =
      liveEvent?.id ||
      existingRefs.find((r) => r.google_calendar_id === res.google_calendar_id)?.event_id ||
      null;

    if (
      liveEvent &&
      liveEvent.summary === targetSummary &&
      (liveEvent.transparency || "opaque") === targetTransparency &&
      liveEvent.colorId === targetColorId &&
      sameTimestamp(liveEvent.start?.dateTime, window.startsAt) &&
      sameTimestamp(liveEvent.end?.dateTime, window.endsAt)
    ) {
      updatedRefs.push({
        resource_id: res.id,
        google_calendar_id: res.google_calendar_id,
        event_id: liveEvent.id,
      });
      continue;
    }

    const safeTz = normalizeTimeZone(window.timezone);
    const body = {
      summary: targetSummary,
      description: `Mirrored automatically from Family Calendar via SovereignEngine (${formatReadableWindow(window.startsAt, window.endsAt, safeTz)}).`,
      start: { dateTime: window.startsAt, timeZone: safeTz },
      end: { dateTime: window.endsAt, timeZone: safeTz },
      transparency: targetTransparency,
      colorId: targetColorId,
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
        await sleep(120);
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
      console.error(`Failed mirroring event "${cleanTitle}" (${externalEventId}) to ${res.name}:`, errDetail);
      errors.push(`${cleanTitle} (${externalEventId}) -> ${res.name}: ${createRes.status} ${errDetail}`);
    }

    await sleep(120);
  }

  return { refs: updatedRefs, errors };
}

async function deleteMirroredStudioEvents(
  accessToken: string,
  adminCalendarId: string,
  refs: MirroredCalendarRef[],
  targetResources?: ResourceRow[],
  externalEventId?: string,
  prefetchedMirrors?: Map<string, Map<string, GoogleEvent>>,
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

  if (targetResources && externalEventId && prefetchedMirrors) {
    for (const res of targetResources) {
      if (!res.google_calendar_id || res.google_calendar_id.toLowerCase() === adminCalendarId.toLowerCase()) {
        continue;
      }
      const liveEvent = prefetchedMirrors.get(res.google_calendar_id)?.get(externalEventId);
      if (liveEvent && !deletedIds.has(liveEvent.id)) {
        await googleCalendarFetch(
          accessToken,
          `/calendars/${encodeURIComponent(res.google_calendar_id)}/events/${encodeURIComponent(liveEvent.id)}?sendUpdates=none`,
          { method: "DELETE" },
        ).catch(() => {});
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Idempotent Review Event on Nnamdi Media Primary Calendar with No-Op Skip
// ---------------------------------------------------------------------------
async function ensureReviewEvent(
  accessToken: string,
  adminCalendarId: string,
  brandsLabel: string,
  externalEventId: string,
  rawSummary: string,
  window: { startsAt: string; endsAt: string; timezone: string },
  holdExpiresAt: string | null,
  currentState: HoldVisualState = "review",
  forceImmediatePush = false,
  existingReviewEvent?: GoogleEvent | null,
): Promise<{ eventId: string | null; popupMinutes: number; immediatePush: boolean }> {
  const safeTz = normalizeTimeZone(window.timezone);
  const cleanTitle = stripWorkflowPrefix(rawSummary);
  const popup = computeImmediatePopupMinutes(window.startsAt);
  const activeState: HoldVisualState = forceImmediatePush ? "review" : currentState;
  const targetSummary = formatStateSummary(activeState, cleanTitle);
  const isFree = activeState === "maybe" || activeState === "no";
  const targetTransparency = isFree ? "transparent" : "opaque";
  const colorMap: Record<HoldVisualState, string> = {
    review: "6",
    locked: "2",
    maybe: "5",
    no: "8",
    conflict: "11",
  };
  const targetColorId = colorMap[activeState];

  if (existingReviewEvent?.id) {
    if (
      !forceImmediatePush &&
      existingReviewEvent.summary === targetSummary &&
      (existingReviewEvent.transparency || "opaque") === targetTransparency &&
      existingReviewEvent.colorId === targetColorId &&
      sameTimestamp(existingReviewEvent.start?.dateTime, window.startsAt) &&
      sameTimestamp(existingReviewEvent.end?.dateTime, window.endsAt)
    ) {
      return {
        eventId: existingReviewEvent.id,
        popupMinutes: popup.minutes,
        immediatePush: popup.immediate,
      };
    }

    const patchBody: Record<string, unknown> = {
      summary: targetSummary,
      start: { dateTime: window.startsAt, timeZone: safeTz },
      end: { dateTime: window.endsAt, timeZone: safeTz },
      transparency: targetTransparency,
      colorId: targetColorId,
      reminders: {
        useDefault: false,
        overrides: activeState === "review" ? [{ method: "popup", minutes: popup.minutes }] : [],
      },
      extendedProperties: {
        private: {
          sovereign_source: "family_hold_review",
          external_event_id: externalEventId,
          original_summary: cleanTitle,
        },
      },
    };

    if (forceImmediatePush) {
      patchBody.attendees = [
        {
          email: adminCalendarId,
          responseStatus: "needsAction",
        },
      ];
    }

    await googleCalendarFetch(
      accessToken,
      `/calendars/${encodeURIComponent(adminCalendarId)}/events/${encodeURIComponent(existingReviewEvent.id)}?sendUpdates=none`,
      {
        method: "PATCH",
        body: JSON.stringify(patchBody),
      },
    ).catch(() => {});

    return {
      eventId: existingReviewEvent.id,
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
    summary: formatStateSummary("review", cleanTitle),
    description: [
      `Family calendar hold mirrored across ${brandsLabel}.`,
      `Window: ${formatReadableWindow(window.startsAt, window.endsAt, safeTz)}`,
      `Auto-releases to [0] Maybe at: ${expiryLabel} (paused automatically if you are on a confirmed shoot).`,
      ``,
      `• [!] YES   -> Locks both calendars permanently (Busy, notifications off).`,
      `• [0] MAYBE -> Reopens availability now (Free, notifications off).`,
      `• [X] NO    -> Reopens availability now (Free, stays on schedule with notifications off so you can change to Yes anytime).`,
    ].join("\n"),
    start: { dateTime: window.startsAt, timeZone: safeTz },
    end: { dateTime: window.endsAt, timeZone: safeTz },
    transparency: "opaque",
    colorId: "6",
    attendees: [
      {
        email: adminCalendarId,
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
        original_summary: cleanTitle,
      },
    },
  };

  const res = await googleCalendarFetch(
    accessToken,
    `/calendars/${encodeURIComponent(adminCalendarId)}/events?sendUpdates=none`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );

  if (!res.ok) {
    console.error("Failed to create review event:", await res.text());
    return {
      eventId: null,
      popupMinutes: popup.minutes,
      immediatePush: popup.immediate,
    };
  }

  const created = await res.json();
  return {
    eventId: created.id || null,
    popupMinutes: popup.minutes,
    immediatePush: popup.immediate,
  };
}

async function patchReviewEventState(
  accessToken: string,
  adminCalendarId: string,
  reviewEventId: string,
  state: HoldVisualState,
  rawSummary: string,
  window?: { startsAt: string; endsAt: string; timezone: string },
): Promise<void> {
  const cleanTitle = stripWorkflowPrefix(rawSummary);
  const patchBody: Record<string, unknown> = {
    summary: formatStateSummary(state, cleanTitle),
  };

  if (window) {
    const safeTz = normalizeTimeZone(window.timezone);
    patchBody.start = { dateTime: window.startsAt, timeZone: safeTz };
    patchBody.end = { dateTime: window.endsAt, timeZone: safeTz };
  }

  if (state === "locked") {
    patchBody.transparency = "opaque";
    patchBody.colorId = "2";
    patchBody.reminders = { useDefault: false, overrides: [] };
  } else if (state === "maybe") {
    patchBody.transparency = "transparent";
    patchBody.colorId = "5";
    patchBody.reminders = { useDefault: false, overrides: [] };
  } else if (state === "no") {
    patchBody.transparency = "transparent";
    patchBody.colorId = "8";
    patchBody.reminders = { useDefault: false, overrides: [] };
  } else if (state === "conflict") {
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
    `/calendars/${encodeURIComponent(adminCalendarId)}/events/${encodeURIComponent(reviewEventId)}?sendUpdates=none`,
    {
      method: "PATCH",
      body: JSON.stringify(patchBody),
    },
  ).catch(() => {});
}

async function deleteReviewEvent(
  accessToken: string,
  adminCalendarId: string,
  reviewEventId: string | null | undefined,
  prefetchedReview?: GoogleEvent | null,
): Promise<void> {
  const idToDelete = prefetchedReview?.id || reviewEventId;
  if (idToDelete) {
    await googleCalendarFetch(
      accessToken,
      `/calendars/${encodeURIComponent(adminCalendarId)}/events/${encodeURIComponent(idToDelete)}?sendUpdates=none`,
      { method: "DELETE" },
    ).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Fire Mobile Push Notifications Now for Pending [?] Hold Events
// ---------------------------------------------------------------------------
async function triggerPendingHoldNotifications(
  supabase: SupabaseClient,
  accessToken: string,
  adminCalendarId: string,
  allResources: ResourceRow[],
): Promise<Record<string, unknown>> {
  const brandsLabel = allResources.map((r) => r.name).join(" & ") || "Nnamdi Media & Nfinity Studios";
  const prefetched = await prefetchTaggedEvents(accessToken, adminCalendarId, "family_hold_review");

  const { data: rows, error } = await supabase
    .from("resource_blocks")
    .select("external_event_id, summary, blocked_range, timezone, hold_expires_at, review_status")
    .eq("block_source", "family_calendar")
    .in("review_status", ["pending_review", "auto_released_maybe"])
    .order("blocked_range", { ascending: true });

  if (error) throw error;

  const seen = new Set<string>();
  const notified: Array<Record<string, unknown>> = [];

  for (const row of rows || []) {
    if (!row.external_event_id || seen.has(row.external_event_id)) continue;
    seen.add(row.external_event_id);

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
      adminCalendarId,
      brandsLabel,
      row.external_event_id,
      row.summary || "Family Hold",
      window,
      row.hold_expires_at,
      "review",
      true,
      prefetched.byExternalId.get(row.external_event_id) || null,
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
      title: formatStateSummary("review", stripWorkflowPrefix(row.summary)),
      window_est: formatReadableWindow(window.startsAt, window.endsAt, window.timezone),
      review_event_id: review.eventId,
      popup_offset_minutes: review.popupMinutes,
      push_delivery: review.immediatePush
        ? `Scheduled (~60 seconds to ${adminCalendarId} mobile app)`
        : "Event is >28 days out (scheduled 24h before event start)",
    });

    await sleep(120);
  }

  return {
    admin_calendar_id: adminCalendarId,
    total_pending_holds_notified: notified.length,
    events: notified,
  };
}

// ---------------------------------------------------------------------------
// Reconcile Mobile Responses ([!], [0], [X]) & Cron Auto-Maybe Releases
// ---------------------------------------------------------------------------
async function syncReviewInviteResponses(
  supabase: SupabaseClient,
  accessToken: string,
  adminCalendarId: string,
  allResources: ResourceRow[],
  prefetchedReviews: Map<string, GoogleEvent>,
  prefetchedMirrors: Map<string, Map<string, GoogleEvent>>,
): Promise<Record<string, unknown>> {
  let sanctioned = 0;
  let releasedMaybe = 0;
  let releasedNo = 0;
  let conflicts = 0;

  for (const [externalEventId, ev] of prefetchedReviews.entries()) {
    if (ev.status === "cancelled") continue;

    const cleanTitle = stripWorkflowPrefix(
      ev.extendedProperties?.private?.original_summary || ev.summary,
    );

    const adminAttendee = (ev.attendees || []).find(
      (a) => a.email?.toLowerCase() === adminCalendarId.toLowerCase(),
    );
    const rsvp = adminAttendee?.responseStatus;
    if (!rsvp || rsvp === "needsAction") continue;

    const { data: existingBlocks } = await supabase
      .from("resource_blocks")
      .select("id, resource_id, status, review_status, summary, mirrored_calendar_events")
      .eq("block_source", "family_calendar")
      .eq("external_event_id", externalEventId);

    const block = existingBlocks?.[0];
    if (!block) continue;

    const scopedIds = new Set((existingBlocks || []).map((b) => b.resource_id));
    const scopedResources = allResources.filter((r) => scopedIds.has(r.id));

    if (rsvp === "accepted" && block.review_status !== "sanctioned" && block.review_status !== "conflict_client_booked") {
      const { data: outcomeData, error } = await supabase.rpc("review_family_hold", {
        p_external_event_id: externalEventId,
        p_decision: "sanction",
      });
      if (!error && outcomeData) {
        if (outcomeData.outcome === "conflict_client_booked") {
          conflicts++;
          await patchReviewEventState(accessToken, adminCalendarId, ev.id, "conflict", cleanTitle);
        } else {
          await supabase
            .from("resource_blocks")
            .update({
              status: "active",
              review_status: "sanctioned",
              hold_expires_at: null,
              reviewed_at: new Date().toISOString(),
            })
            .eq("block_source", "family_calendar")
            .eq("external_event_id", externalEventId);

          sanctioned++;
          await patchReviewEventState(accessToken, adminCalendarId, ev.id, "locked", cleanTitle);
          const window = parseEventWindow(ev);
          if (window) {
            const mirrorRes = await upsertMirroredStudioEvents(
              accessToken,
              adminCalendarId,
              scopedResources,
              externalEventId,
              cleanTitle,
              window,
              (block.mirrored_calendar_events as MirroredCalendarRef[]) || [],
              "locked",
              prefetchedMirrors,
            );
            if (mirrorRes.refs.length > 0) {
              await supabase
                .from("resource_blocks")
                .update({ mirrored_calendar_events: mirrorRes.refs })
                .eq("block_source", "family_calendar")
                .eq("external_event_id", externalEventId);
            }
          }
        }
      }
    } else if (rsvp === "tentative" && block.review_status !== "manual_released_maybe") {
      const { error } = await supabase.rpc("review_family_hold", {
        p_external_event_id: externalEventId,
        p_decision: "maybe",
      });
      if (!error) {
        releasedMaybe++;
        await patchReviewEventState(accessToken, adminCalendarId, ev.id, "maybe", cleanTitle);
        const window = parseEventWindow(ev);
        if (window) {
          await upsertMirroredStudioEvents(
            accessToken,
            adminCalendarId,
            scopedResources,
            externalEventId,
            cleanTitle,
            window,
            (block.mirrored_calendar_events as MirroredCalendarRef[]) || [],
            "maybe",
            prefetchedMirrors,
          );
        }
      }
    } else if (rsvp === "declined" && block.review_status !== "released") {
      const { error } = await supabase.rpc("review_family_hold", {
        p_external_event_id: externalEventId,
        p_decision: "release",
      });
      if (!error) {
        releasedNo++;
        await patchReviewEventState(accessToken, adminCalendarId, ev.id, "no", cleanTitle);
        const window = parseEventWindow(ev);
        if (window) {
          await upsertMirroredStudioEvents(
            accessToken,
            adminCalendarId,
            scopedResources,
            externalEventId,
            cleanTitle,
            window,
            (block.mirrored_calendar_events as MirroredCalendarRef[]) || [],
            "no",
            prefetchedMirrors,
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
    const cleanTitle = stripWorkflowPrefix(row.summary);

    if (row.review_calendar_event_id) {
      await patchReviewEventState(
        accessToken,
        adminCalendarId,
        row.review_calendar_event_id,
        "maybe",
        cleanTitle,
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
            summary: formatStateSummary("maybe", cleanTitle),
            transparency: "transparent",
            colorId: "5",
            reminders: { useDefault: false, overrides: [] },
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
    rsvp_locked_exclamation: sanctioned,
    rsvp_maybe_zero: releasedMaybe,
    rsvp_no_x: releasedNo,
    rsvp_conflicts: conflicts,
    cron_maybe_zero_synced: reconciledIds.size,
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
      if (calId && !seen.has(calId)) {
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
// Fetch Events (returns wasFullScan = true whenever syncToken was absent/reset)
// ---------------------------------------------------------------------------
async function fetchCalendarEvents(
  accessToken: string,
  calendarId: string,
  syncToken: string | null,
  fullAudit = false,
): Promise<{
  events: GoogleEvent[];
  nextSyncToken: string | null;
  wasFullScan: boolean;
  windowStartIso: string;
  windowEndIso: string;
}> {
  const events: GoogleEvent[] = [];
  let pageToken: string | undefined = undefined;
  let nextSyncToken: string | null = null;
  let activeSyncToken = fullAudit ? null : syncToken;
  const windowStartIso = new Date(Date.now() - 24 * 3600_000).toISOString();
  const windowEndIso = new Date(Date.now() + 365 * 24 * 3600_000).toISOString();

  while (true) {
    const params = new URLSearchParams({
      singleEvents: "true",
      maxResults: "250",
    });

    if (activeSyncToken) {
      params.set("syncToken", activeSyncToken);
    } else {
      params.set("timeMin", windowStartIso);
      params.set("timeMax", windowEndIso);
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

  return {
    events,
    nextSyncToken,
    wasFullScan: activeSyncToken === null,
    windowStartIso,
    windowEndIso,
  };
}

// ---------------------------------------------------------------------------
// Sync, Deduplicate & Purge Orphans from Shared Family Calendar -> NMC & Nfinity
// ---------------------------------------------------------------------------
async function syncFamilyCalendar(
  supabase: SupabaseClient,
  accessToken: string,
  adminCalendarId: string,
  ownerResourceId: string,
  familyCalendarId: string,
  allResources: ResourceRow[],
  prefetchedReviews: Map<string, GoogleEvent>,
  prefetchedMirrors: Map<string, Map<string, GoogleEvent>>,
  initialDuplicatesPurged: number,
  fullAudit = false,
): Promise<Record<string, unknown>> {
  const { data: channelRow } = await supabase
    .from("google_calendar_channels")
    .select("id, sync_token")
    .eq("google_calendar_id", familyCalendarId)
    .maybeSingle();

  const { events, nextSyncToken, wasFullScan, windowStartIso, windowEndIso } =
    await fetchCalendarEvents(
      accessToken,
      familyCalendarId,
      channelRow?.sync_token || null,
      fullAudit,
    );

  const targetResources = await resolveFamilyTargetResources(supabase, ownerResourceId, allResources);
  const targetResourceIds = targetResources.map((r) => r.id);
  const brandsLabel = targetResources.map((r) => r.name).join(" & ") || "Nnamdi Media & Nfinity Studios";

  let createdCount = 0;
  let updatedCount = 0;
  let clearedCount = 0;
  let orphansPurgedCount = 0;
  const mirrorErrors: string[] = [];
  const skippedFreeManifest: Array<Record<string, unknown>> = [];
  const activeManifest: Array<Record<string, unknown>> = [];
  const liveBusyEventIds = new Set<string>();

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

        await deleteReviewEvent(
          accessToken,
          adminCalendarId,
          reviewEventId,
          prefetchedReviews.get(ev.id) || null,
        );
        await deleteMirroredStudioEvents(
          accessToken,
          adminCalendarId,
          mirroredRefs,
          targetResources,
          ev.id,
          prefetchedMirrors,
        );
        clearedCount++;
      } else {
        // Also purge any stray tagged mirror events even if DB block was already cleared
        if (prefetchedReviews.has(ev.id)) {
          await deleteReviewEvent(accessToken, adminCalendarId, null, prefetchedReviews.get(ev.id));
          clearedCount++;
        }
        await deleteMirroredStudioEvents(
          accessToken,
          adminCalendarId,
          [],
          targetResources,
          ev.id,
          prefetchedMirrors,
        );
        if (ev.status !== "cancelled") {
          skippedFreeManifest.push({
            external_event_id: ev.id,
            summary: ev.summary || "(Untitled)",
            start: ev.start?.dateTime || ev.start?.date || null,
            end: ev.end?.dateTime || ev.end?.date || null,
            reason: "Marked Free (transparent) in Google Calendar",
          });
        }
      }
      continue;
    }

    const window = parseEventWindow(ev);
    if (!window) continue;
    liveBusyEventIds.add(ev.id);

    const blockedRange = `[${window.startsAt},${window.endsAt})`;
    const cleanTitle = stripWorkflowPrefix(ev.summary);

    if (existingRows && existingRows.length > 0) {
      const existingRefs = (existingRows[0]?.mirrored_calendar_events as MirroredCalendarRef[]) || [];
      const visualState = stateFromReviewStatus(existingRows[0]?.review_status);

      const mirrorResult = await upsertMirroredStudioEvents(
        accessToken,
        adminCalendarId,
        targetResources,
        ev.id,
        cleanTitle,
        window,
        existingRefs,
        visualState,
        prefetchedMirrors,
      );
      mirrorErrors.push(...mirrorResult.errors);

      const reviewResult = await ensureReviewEvent(
        accessToken,
        adminCalendarId,
        brandsLabel,
        ev.id,
        cleanTitle,
        window,
        null,
        visualState,
        false,
        prefetchedReviews.get(ev.id) || null,
      );

      await supabase
        .from("resource_blocks")
        .update({
          status: "active",
          blocked_range: blockedRange,
          summary: cleanTitle,
          timezone: window.timezone,
          mirrored_calendar_events: mirrorResult.refs,
          ...(reviewResult.eventId ? { review_calendar_event_id: reviewResult.eventId } : {}),
        })
        .eq("block_source", "family_calendar")
        .eq("external_event_id", ev.id);

      updatedCount++;
      activeManifest.push({
        external_event_id: ev.id,
        display_title: formatStateSummary(visualState, cleanTitle),
        starts_at: window.startsAt,
        ends_at: window.endsAt,
        review_status: existingRows[0]?.review_status,
        nfinity_events_linked: mirrorResult.refs.length,
      });
      continue;
    }

    const mirrorResult = await upsertMirroredStudioEvents(
      accessToken,
      adminCalendarId,
      targetResources,
      ev.id,
      cleanTitle,
      window,
      [],
      "review",
      prefetchedMirrors,
    );
    mirrorErrors.push(...mirrorResult.errors);

    const rowsToInsert = targetResourceIds.map((resourceId) => ({
      resource_id: resourceId,
      block_source: "family_calendar",
      status: "active",
      review_status: "pending_review",
      blocked_range: blockedRange,
      summary: cleanTitle,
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
    const reviewResult = await ensureReviewEvent(
      accessToken,
      adminCalendarId,
      brandsLabel,
      ev.id,
      cleanTitle,
      window,
      holdExpiresAt,
      "review",
      false,
      prefetchedReviews.get(ev.id) || null,
    );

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
      display_title: formatStateSummary("review", cleanTitle),
      starts_at: window.startsAt,
      ends_at: window.endsAt,
      review_status: "pending_review",
      nfinity_events_linked: mirrorResult.refs.length,
    });
  }

  // -------------------------------------------------------------------------
  // Full-Scan Orphan Reconciliation Sweep:
  // Any active family_calendar block or NMC/Nfinity mirror event whose source
  // event vanished from Family Calendar is immediately cancelled and deleted.
  // -------------------------------------------------------------------------
  if (wasFullScan) {
    const { data: activeBlocks } = await supabase
      .from("resource_blocks")
      .select("external_event_id, review_calendar_event_id, mirrored_calendar_events")
      .eq("block_source", "family_calendar")
      .eq("status", "active")
      .in("resource_id", targetResourceIds)
      .overlaps("blocked_range", `[${windowStartIso},${windowEndIso})`);

    const orphanedExternalIds = new Map<
      string,
      { reviewEventId?: string | null; mirroredRefs: MirroredCalendarRef[] }
    >();

    for (const blk of activeBlocks || []) {
      if (!blk.external_event_id || liveBusyEventIds.has(blk.external_event_id)) continue;
      const existing = orphanedExternalIds.get(blk.external_event_id);
      orphanedExternalIds.set(blk.external_event_id, {
        reviewEventId: existing?.reviewEventId || blk.review_calendar_event_id,
        mirroredRefs:
          (existing?.mirroredRefs?.length
            ? existing.mirroredRefs
            : (blk.mirrored_calendar_events as MirroredCalendarRef[])) || [],
      });
    }

    // Also inspect prefetched NMC & Nfinity calendar events in case DB block was already gone
    for (const [extId, revEv] of prefetchedReviews.entries()) {
      if (liveBusyEventIds.has(extId) || orphanedExternalIds.has(extId)) continue;
      const evWin = parseEventWindow(revEv);
      if (evWin && evWin.endsAt >= windowStartIso && evWin.startsAt <= windowEndIso) {
        orphanedExternalIds.set(extId, { reviewEventId: revEv.id, mirroredRefs: [] });
      }
    }

    for (const mirrorMap of prefetchedMirrors.values()) {
      for (const [extId, mirEv] of mirrorMap.entries()) {
        if (liveBusyEventIds.has(extId) || orphanedExternalIds.has(extId)) continue;
        const evWin = parseEventWindow(mirEv);
        if (evWin && evWin.endsAt >= windowStartIso && evWin.startsAt <= windowEndIso) {
          orphanedExternalIds.set(extId, { reviewEventId: null, mirroredRefs: [] });
        }
      }
    }

    for (const [orphanExtId, meta] of orphanedExternalIds.entries()) {
      await supabase
        .from("resource_blocks")
        .update({
          status: "cancelled",
          hold_expires_at: null,
          reviewed_at: new Date().toISOString(),
          reason: "purged_deleted_from_family_calendar",
        })
        .eq("block_source", "family_calendar")
        .eq("external_event_id", orphanExtId);

      await deleteReviewEvent(
        accessToken,
        adminCalendarId,
        meta.reviewEventId,
        prefetchedReviews.get(orphanExtId) || null,
      );
      await deleteMirroredStudioEvents(
        accessToken,
        adminCalendarId,
        meta.mirroredRefs,
        targetResources,
        orphanExtId,
        prefetchedMirrors,
      );
      orphansPurgedCount++;
      await sleep(100);
    }
  }

  await persistCalendarSyncToken(
    supabase,
    ownerResourceId,
    familyCalendarId,
    channelRow?.id,
    nextSyncToken,
  );

  return {
    calendar_id: familyCalendarId,
    admin_calendar_id: adminCalendarId,
    scoped_resources: targetResources.map((r) => r.name),
    scan_mode: wasFullScan ? "full_365d_with_orphan_sweep" : "incremental_delta",
    events_scanned: events.length,
    holds_created: createdCount,
    holds_reconciled: updatedCount,
    holds_cleared_free_or_deleted: clearedCount,
    orphaned_events_purged: orphansPurgedCount,
    duplicate_calendar_events_purged: initialDuplicatesPurged,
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
  fullAudit = false,
): Promise<Record<string, unknown>> {
  if (!resource.google_calendar_id) {
    return { resource_id: resource.id, skipped: true };
  }

  const { data: channelRow } = await supabase
    .from("google_calendar_channels")
    .select("id, sync_token")
    .eq("google_calendar_id", resource.google_calendar_id)
    .maybeSingle();

  const { events, nextSyncToken, wasFullScan, windowStartIso, windowEndIso } =
    await fetchCalendarEvents(
      accessToken,
      resource.google_calendar_id,
      channelRow?.sync_token || null,
      fullAudit,
    );

  let upserted = 0;
  let cancelled = 0;
  const liveDirectEventIds = new Set<string>();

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
    liveDirectEventIds.add(ev.id);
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

  if (wasFullScan) {
    const { data: activeDirect } = await supabase
      .from("resource_blocks")
      .select("id, google_event_id")
      .eq("resource_id", resource.id)
      .eq("block_source", "google_calendar")
      .eq("status", "active")
      .overlaps("blocked_range", `[${windowStartIso},${windowEndIso})`);

    for (const blk of activeDirect || []) {
      if (blk.google_event_id && !liveDirectEventIds.has(blk.google_event_id)) {
        await supabase
          .from("resource_blocks")
          .update({ status: "cancelled" })
          .eq("id", blk.id);
        cancelled++;
      }
    }
  }

  await persistCalendarSyncToken(
    supabase,
    resource.id,
    resource.google_calendar_id,
    channelRow?.id,
    nextSyncToken,
  );

  return {
    resource_id: resource.id,
    direct_blocks_upserted: upserted,
    direct_blocks_cancelled: cancelled,
  };
}

// ---------------------------------------------------------------------------
// HTTP Entrypoint (Channel-Scoped Webhook Routing to Eliminate Echo Loops)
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

    const incomingChannelId = req.headers.get("x-goog-channel-id");
    const fullAudit = payload.action === "audit_and_reconcile";
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const accessToken = await getGoogleAccessToken();

    const { data: resources, error: resErr } = await supabase
      .from("resources")
      .select("id, name, google_calendar_id, metadata")
      .eq("is_active", true);

    if (resErr) throw resErr;
    const allResources = (resources || []) as ResourceRow[];
    const adminCalendarId = resolveAdminCalendarId(allResources);

    if (payload.action === "register_watches") {
      const watchSummary = await registerAllCalendarWatches(supabase, accessToken, allResources);
      return new Response(JSON.stringify({ ok: true, action: "register_watches", ...watchSummary }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (payload.action === "notify_pending_holds") {
      const notifySummary = await triggerPendingHoldNotifications(
        supabase,
        accessToken,
        adminCalendarId,
        allResources,
      );
      return new Response(JSON.stringify({ ok: true, action: "notify_pending_holds", ...notifySummary }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    let webhookCalendarId: string | null = null;
    if (incomingChannelId && !payload.action) {
      const { data: chRow } = await supabase
        .from("google_calendar_channels")
        .select("google_calendar_id")
        .eq("channel_id", incomingChannelId)
        .maybeSingle();
      webhookCalendarId = chRow?.google_calendar_id || null;
    }

    const familyCalendarIds = new Set<string>();
    for (const res of allResources) {
      const list = Array.isArray(res.metadata?.family_calendars)
        ? (res.metadata!.family_calendars as Array<{ calendar_id?: string } | string>)
        : [];
      for (const entry of list) {
        const fcId = typeof entry === "string" ? entry : entry?.calendar_id;
        if (fcId) familyCalendarIds.add(fcId);
      }
    }

    const isManualOrCron = !webhookCalendarId;
    const isFamilyWebhook = webhookCalendarId !== null && familyCalendarIds.has(webhookCalendarId);
    const isAdminWebhook =
      webhookCalendarId !== null &&
      webhookCalendarId.toLowerCase() === adminCalendarId.toLowerCase();

    const shouldRunRsvp = isManualOrCron || isAdminWebhook;
    const shouldRunFamily = isManualOrCron || isFamilyWebhook;

    let totalDuplicatesPurged = 0;
    let reviewPrefetchMap = new Map<string, GoogleEvent>();
    const prefetchedMirrors = new Map<string, Map<string, GoogleEvent>>();

    if (shouldRunRsvp || shouldRunFamily) {
      const reviewPrefetch = await prefetchTaggedEvents(accessToken, adminCalendarId, "family_hold_review");
      totalDuplicatesPurged += reviewPrefetch.duplicatesRemoved;
      reviewPrefetchMap = reviewPrefetch.byExternalId;

      for (const res of allResources) {
        if (!res.google_calendar_id || res.google_calendar_id.toLowerCase() === adminCalendarId.toLowerCase()) {
          continue;
        }
        const mirrorPrefetch = await prefetchTaggedEvents(
          accessToken,
          res.google_calendar_id,
          "family_calendar_mirror",
        );
        totalDuplicatesPurged += mirrorPrefetch.duplicatesRemoved;
        prefetchedMirrors.set(res.google_calendar_id, mirrorPrefetch.byExternalId);
      }
    }

    const rsvpSummary = shouldRunRsvp
      ? await syncReviewInviteResponses(
          supabase,
          accessToken,
          adminCalendarId,
          allResources,
          reviewPrefetchMap,
          prefetchedMirrors,
        )
      : { skipped_for_channel: webhookCalendarId };

    const familyResults: Record<string, unknown>[] = [];
    const directResults: Record<string, unknown>[] = [];
    const syncedFamilyIds = new Set<string>();

    for (const res of allResources) {
      if (shouldRunFamily) {
        const familyCalendars = Array.isArray(res.metadata?.family_calendars)
          ? (res.metadata!.family_calendars as Array<{ calendar_id?: string } | string>)
          : [];
        for (const entry of familyCalendars) {
          const fcId = typeof entry === "string" ? entry : entry?.calendar_id;
          if (!fcId || syncedFamilyIds.has(fcId)) continue;
          if (isFamilyWebhook && fcId !== webhookCalendarId) continue;
          syncedFamilyIds.add(fcId);
          familyResults.push(
            await syncFamilyCalendar(
              supabase,
              accessToken,
              adminCalendarId,
              res.id,
              fcId,
              allResources,
              reviewPrefetchMap,
              prefetchedMirrors,
              totalDuplicatesPurged,
              fullAudit,
            ),
          );
        }
      }

      if (
        res.google_calendar_id &&
        !familyCalendarIds.has(res.google_calendar_id) &&
        (isManualOrCron || res.google_calendar_id.toLowerCase() === webhookCalendarId?.toLowerCase())
      ) {
        directResults.push(await syncDirectResourceCalendar(supabase, accessToken, res, fullAudit));
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        mode: fullAudit
          ? "audit_and_reconcile_365d"
          : webhookCalendarId
            ? `webhook:${webhookCalendarId}`
            : "incremental_sync",
        admin_calendar_id: adminCalendarId,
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