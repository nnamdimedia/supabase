import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getGoogleAccessToken, toBase64Url } from "../_shared/google-auth.ts";

const STUDIO_ADDRESS = "2530 Spring Grove Ave, Cincinnati, OH 45214";

interface LinkedCalendarEvent {
  resource_id: string;
  resource_name: string;
  google_calendar_id: string;
  event_id: string;
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatCincyDateTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(iso));
}

async function deleteGoogleCalendarEvent(
  accessToken: string,
  calendarIdRaw: string,
  eventId: string,
  sendUpdates: "all" | "none" = "none"
) {
  const res = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarIdRaw)}/events/${encodeURIComponent(eventId)}?sendUpdates=${sendUpdates}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );
  // 204 No Content = deleted; 404/410 = already deleted
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    throw new Error(`Google Calendar delete failed (${res.status}): ${await res.text()}`);
  }
}

function buildConfirmationHtml(params: {
  isNfinity: boolean;
  isVipHold: boolean;
  bookingNumber: string;
  clientName: string;
  serviceName: string;
  startsAt: string;
  endsAt: string;
  locationLine: string;
  totalDueCents: number;
  amountPaidCents: number;
  balanceDueCents: number;
  holdExpiresAt: string | null;
  addons: Array<{ name: string; quantity: number; total_price_cents: number }>;
}): string {
  const brandTitle = params.isNfinity
    ? "NFINITY STUDIOS // CINCINNATI"
    : "NNAMDI MEDIA CONSULTANTS";
  const statusHeadline = params.isVipHold
    ? "24-Hour Executive Production Hold Secured"
    : "Production Schedule & Retainer Confirmed";

  const addonRows = params.addons
    .map(
      (a) =>
        `<tr>
          <td style="padding:8px 0;border-bottom:1px solid #262626;color:#d4d4d4;">${a.name} (×${a.quantity})</td>
          <td style="padding:8px 0;border-bottom:1px solid #262626;text-align:right;color:#ffffff;">${formatUsd(a.total_price_cents)}</td>
        </tr>`
    )
    .join("");

  const vipBanner = params.isVipHold && params.holdExpiresAt
    ? `<div style="background:#1c1917;border-left:3px solid #d4af37;padding:14px 16px;margin:20px 0;color:#e7e5e4;font-size:13px;">
        <strong>PRIORITY HOLD EXPIRATION:</strong> Your studio &amp; production resources are locked until <strong>${formatCincyDateTime(params.holdExpiresAt)}</strong>. Complete retainer settlement prior to expiration to convert this hold into a permanent booking.
      </div>`
    : "";

  return `<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#f5f5f5;">
  <div style="max-width:620px;margin:0 auto;padding:40px 24px;">
    <div style="border-bottom:1px solid #262626;padding-bottom:20px;margin-bottom:28px;">
      <div style="font-size:11px;letter-spacing:2.5px;color:#a3a3a3;text-transform:uppercase;">${brandTitle}</div>
      <h1 style="margin:10px 0 4px;font-size:22px;font-weight:500;color:#ffffff;">${statusHeadline}</h1>
      <div style="font-family:monospace;font-size:13px;color:#a3a3a3;">REF: ${params.bookingNumber}</div>
    </div>

    <p style="font-size:15px;line-height:1.6;color:#e5e5e5;">${params.clientName},</p>
    <p style="font-size:14px;line-height:1.6;color:#a3a3a3;">
      Your production window has been locked into our master studio calendar. A calendar invitation has been dispatched to your email address.
    </p>

    ${vipBanner}

    <div style="background:#141414;border:1px solid #262626;padding:20px;margin:24px 0;">
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <tr>
          <td style="padding:8px 0;color:#a3a3a3;">Engagement</td>
          <td style="padding:8px 0;text-align:right;font-weight:600;color:#ffffff;">${params.serviceName}</td>
        </tr>
        <tr>
          <td style="padding:8px 0;color:#a3a3a3;">Call Time</td>
          <td style="padding:8px 0;text-align:right;color:#ffffff;">${formatCincyDateTime(params.startsAt)}</td>
        </tr>
        <tr>
          <td style="padding:8px 0;color:#a3a3a3;">Wrap Time</td>
          <td style="padding:8px 0;text-align:right;color:#ffffff;">${formatCincyDateTime(params.endsAt)}</td>
        </tr>
        <tr>
          <td style="padding:8px 0;color:#a3a3a3;">Location</td>
          <td style="padding:8px 0;text-align:right;color:#ffffff;">${params.locationLine}</td>
        </tr>
        ${addonRows}
        <tr>
          <td style="padding:12px 0 4px;color:#a3a3a3;border-top:1px solid #333;">Total Engagement</td>
          <td style="padding:12px 0 4px;text-align:right;color:#ffffff;border-top:1px solid #333;">${formatUsd(params.totalDueCents)}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;color:#a3a3a3;">Retainer / Deposit Paid</td>
          <td style="padding:4px 0;text-align:right;color:#4ade80;">${formatUsd(params.amountPaidCents)}</td>
        </tr>
        <tr>
          <td style="padding:8px 0 0;font-weight:600;color:#ffffff;">Remaining Balance (Due Day 1)</td>
          <td style="padding:8px 0 0;text-align:right;font-weight:600;color:#ffffff;">${formatUsd(params.balanceDueCents)}</td>
        </tr>
      </table>
    </div>

    <div style="font-size:11px;line-height:1.6;color:#737373;border-top:1px solid #262626;padding-top:18px;">
      <strong>PRODUCTION &amp; LICENSING NOTICE:</strong> Remaining balances are due on the first day of production prior to asset release. Modifications within 7 days (0–60 mi) or 14 days (61+ mi) require a written Change Order. Personal/non-commercial engagements exclude paid advertising, commercial brand promotion, or unauthorized distribution (subject to a 500% Unauthorized Use Surcharge and 150% Credit Kill Penalty).
    </div>
  </div>
</body>
</html>`;
}

async function sendGmailHtml(
  accessToken: string,
  to: string,
  subject: string,
  htmlBody: string
) {
  const senderEmail = Deno.env.get("BOOKING_SENDER_EMAIL") || "booking@charlesnnamdi.com";
  const senderName = Deno.env.get("GOOGLE_SENDER_NAME") ?? "Nnamdi Media";
  const encodedSubject = `=?UTF-8?B?${btoa(unescape(encodeURIComponent(subject)))}?=`;

  const rawMime = [
    `From: "${senderName}" <${senderEmail}>`,
      `Reply-To: "${senderName}" <${senderEmail}>`,
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    "MIME-Version: 1.0",
    'Content-Type: text/html; charset="UTF-8"',
    "",
    htmlBody,
  ].join("\r\n");

  const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ raw: toBase64Url(rawMime) }),
  });

  if (!res.ok) {
    throw new Error(`Gmail API send error: ${await res.text()}`);
  }
}

serve(async (req) => {
  try {
    const payload = await req.json();
    const eventType = payload.type;
    const record = payload.record;
    const oldRecord = payload.old_record;

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // ========================================================================
    // BRANCH 0: ROW DELETED -> SILENTLY PURGE ALL GOOGLE CALENDAR EVENTS
    // ========================================================================
    if (eventType === "DELETE" && oldRecord) {
      const linkedEvents: LinkedCalendarEvent[] = oldRecord.metadata?.linked_calendar_events ?? [];
      const hasEvents =
        Boolean(oldRecord.google_calendar_event_id) ||
        Boolean(oldRecord.google_buffer_event_id) ||
        linkedEvents.length > 0;

      if (!hasEvents) {
        return new Response(JSON.stringify({ skipped: "Deleted booking had no calendar events" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const { data: primaryRes } = await supabase
        .from("resources")
        .select("google_calendar_id")
        .eq("id", oldRecord.primary_resource_id)
        .maybeSingle();

      const primaryCalRaw = primaryRes?.google_calendar_id || "primary";
      const accessToken = await getGoogleAccessToken();

      for (const evtId of [oldRecord.google_calendar_event_id, oldRecord.google_buffer_event_id]) {
        if (!evtId) continue;
        await deleteGoogleCalendarEvent(accessToken, primaryCalRaw, evtId, "none");
      }

      for (const linked of linkedEvents) {
        if (!linked.google_calendar_id || !linked.event_id) continue;
        await deleteGoogleCalendarEvent(accessToken, linked.google_calendar_id, linked.event_id, "none");
      }

      return new Response(JSON.stringify({ ok: true, cleaned_deleted_booking: oldRecord.booking_number }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (!record) {
      return new Response(JSON.stringify({ ignored: true }), { status: 200 });
    }

    // ========================================================================
    // BRANCH C: T-12H STAND-DOWN UNPAID -> MUTATE GCAL TITLE TO RED-FLAG HOLD
    // ========================================================================
    if (
      record.status === "stand_down_unpaid" &&
      oldRecord?.status !== "stand_down_unpaid" &&
      record.google_calendar_event_id
    ) {
      const { data: primaryRes } = await supabase
        .from("resources")
        .select("google_calendar_id")
        .eq("id", record.primary_resource_id)
        .maybeSingle();

      const primaryCalRaw = primaryRes?.google_calendar_id || "primary";
      const accessToken = await getGoogleAccessToken();

      await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(primaryCalRaw)}/events/${encodeURIComponent(record.google_calendar_event_id)}?sendUpdates=none`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            summary: `[HOLD - UNPAID - DO NOT DISPATCH] ${record.booking_number}`,
          }),
        }
      );

      return new Response(JSON.stringify({ ok: true, stand_down_gcal_patched: record.booking_number }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Restore [CONFIRMED] GCal title if a stand_down_unpaid booking cures overnight
    if (
      record.status === "confirmed" &&
      oldRecord?.status === "stand_down_unpaid" &&
      record.google_calendar_event_id
    ) {
      const { data: primaryRes } = await supabase
        .from("resources")
        .select("google_calendar_id")
        .eq("id", record.primary_resource_id)
        .maybeSingle();

      const primaryCalRaw = primaryRes?.google_calendar_id || "primary";
      const accessToken = await getGoogleAccessToken();

      await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(primaryCalRaw)}/events/${encodeURIComponent(record.google_calendar_event_id)}?sendUpdates=none`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            summary: `[CONFIRMED — CLEARED FOR DISPATCH] ${record.booking_number}`,
          }),
        }
      );

      return new Response(JSON.stringify({ ok: true, stand_down_gcal_restored: record.booking_number }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const isConfirmOrHold =
      (record.status === "confirmed" || record.status === "vip_hold") &&
      !record.confirmation_email_sent_at;

    const isCancellation =
      record.status === "cancelled" &&
      oldRecord?.status !== "cancelled" &&
      !record.cancellation_email_sent_at;

    if (!isConfirmOrHold && !isCancellation) {
      return new Response(JSON.stringify({ skipped: "No outbound transition" }), { status: 200 });
    }

    // Load full booking context (service, primary resource, contact, add-ons)
    const { data: booking, error: bkErr } = await supabase
      .from("bookings")
      .select(`
        *,
        services(name, brand, quadrant),
        resources(name, google_calendar_id),
        platform_contacts!contact_id(email, full_name, phone),
        booking_addons(quantity, total_price_cents, addons(name))
      `)
      .eq("id", record.id)
      .single();

    if (bkErr || !booking) throw bkErr ?? new Error("Booking not found");

    const accessToken = await getGoogleAccessToken();
    const primaryCalRaw = booking.resources?.google_calendar_id || "primary";
    const calendarId = encodeURIComponent(primaryCalRaw);
    const isNfinity = booking.services?.brand === "nfinity";
    const locationLine =
      booking.location_mode === "on_location" && booking.location_address
        ? `${booking.location_address} (Zone ${booking.travel_zone})`
        : `Nfinity Studios — ${STUDIO_ADDRESS}`;

    // ========================================================================
    // BRANCH A: CONFIRMED OR 24-HR CORPORATE VIP HOLD
    // ========================================================================
    if (isConfirmOrHold) {
      const isVipHold = booking.status === "vip_hold";
      const prefix = isVipHold ? "[24H VIP HOLD]" : "[CONFIRMED]";
      const eventSummary = `${prefix} ${booking.services?.name} — ${booking.platform_contacts?.full_name} (${booking.booking_number})`;

      // 1. Create Client-Facing Session Event on Primary Google Calendar
      const eventRes = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?sendUpdates=all`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            summary: eventSummary,
            location: locationLine,
            description: [
              `Booking Reference: ${booking.booking_number}`,
              `Client: ${booking.platform_contacts?.full_name} (${booking.platform_contacts?.email})`,
              booking.platform_contacts?.phone ? `Phone: ${booking.platform_contacts.phone}` : null,
              booking.po_number ? `PO #: ${booking.po_number}` : null,
              booking.client_notes ? `Notes: ${booking.client_notes}` : null,
            ]
              .filter(Boolean)
              .join("\n"),
            start: { dateTime: booking.starts_at, timeZone: "America/New_York" },
            end: { dateTime: booking.ends_at, timeZone: "America/New_York" },
            attendees: [
              {
                email: booking.platform_contacts?.email,
                displayName: booking.platform_contacts?.full_name,
              },
            ],
            extendedProperties: {
              private: {
                nmc_booking_id: booking.id,
                nmc_booking_number: booking.booking_number,
              },
            },
          }),
        }
      );

      const createdEvent = await eventRes.json();
      if (!eventRes.ok) {
        throw new Error(`Google Calendar create event failed: ${JSON.stringify(createdEvent)}`);
      }

      // 2. If On-Location Shoot, Block Round-Trip Transit Buffer Privately on Primary Calendar
      let bufferEventId: string | null = null;
      const bufferedStart = new Date(
        new Date(booking.starts_at).getTime() - (booking.buffer_before_mins ?? 0) * 60_000
      ).toISOString();
      const bufferedEnd = new Date(
        new Date(booking.ends_at).getTime() + (booking.buffer_after_mins ?? 0) * 60_000
      ).toISOString();

      if (booking.location_mode === "on_location" && booking.travel_duration_mins > 0) {
        const bufRes = await fetch(
          `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?sendUpdates=none`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              summary: `[TRANSIT & SETUP BUFFER] ${booking.booking_number} (Zone ${booking.travel_zone} • ${booking.travel_distance_miles} mi)`,
              start: { dateTime: bufferedStart, timeZone: "America/New_York" },
              end: { dateTime: bufferedEnd, timeZone: "America/New_York" },
              transparency: "opaque",
              visibility: "private",
              extendedProperties: {
                private: { nmc_booking_id: booking.id, nmc_is_buffer: "true" },
              },
            }),
          }
        );
        if (bufRes.ok) {
          const bufData = await bufRes.json();
          bufferEventId = bufData.id;
        }
      }

      // 2b. Mirror Opaque Block onto All Active Linked Resource Calendars (resource_dependencies)
      const linkedCalendarEvents: LinkedCalendarEvent[] = [];
      const { data: deps } = await supabase
        .from("resource_dependencies")
        .select("target_resource_id")
        .eq("source_resource_id", booking.primary_resource_id)
        .eq("is_active", true);

      const targetIds = (deps ?? [])
        .map((d: { target_resource_id: string }) => d.target_resource_id)
        .filter((id: string) => id && id !== booking.primary_resource_id);

      if (targetIds.length > 0) {
        const { data: linkedResources } = await supabase
          .from("resources")
          .select("id, name, google_calendar_id")
          .in("id", targetIds)
          .eq("is_active", true);

        for (const res of linkedResources ?? []) {
          if (!res.google_calendar_id || res.google_calendar_id === primaryCalRaw) continue;

          const linkedRes = await fetch(
            `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(res.google_calendar_id)}/events?sendUpdates=none`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                summary: `${prefix} [LINKED BLOCK] ${booking.services?.name} — ${booking.platform_contacts?.full_name} (${booking.booking_number})`,
                location: locationLine,
                description: [
                  `Linked Resource Hold (${booking.resources?.name ?? "Primary"} → ${res.name})`,
                  `Booking Reference: ${booking.booking_number}`,
                  `Client: ${booking.platform_contacts?.full_name} (${booking.platform_contacts?.email})`,
                  `Includes setup/teardown buffers (${booking.buffer_before_mins ?? 0}m before / ${booking.buffer_after_mins ?? 0}m after).`,
                ].join("\n"),
                start: { dateTime: bufferedStart, timeZone: "America/New_York" },
                end: { dateTime: bufferedEnd, timeZone: "America/New_York" },
                transparency: "opaque",
                extendedProperties: {
                  private: {
                    nmc_booking_id: booking.id,
                    nmc_booking_number: booking.booking_number,
                    nmc_is_linked_block: "true",
                  },
                },
              }),
            }
          );

          if (linkedRes.ok) {
            const linkedData = await linkedRes.json();
            linkedCalendarEvents.push({
              resource_id: res.id,
              resource_name: res.name,
              google_calendar_id: res.google_calendar_id,
              event_id: linkedData.id,
            });
          }
        }
      }

      // 3. Send Branded Confirmation Email via Gmail API
      const addonsList = (booking.booking_addons ?? []).map(
        (ba: { quantity: number; total_price_cents: number; addons: { name: string } }) => ({
          name: ba.addons?.name ?? "Add-On",
          quantity: ba.quantity,
          total_price_cents: ba.total_price_cents,
        })
      );

      const html = buildConfirmationHtml({
        isNfinity,
        isVipHold,
        bookingNumber: booking.booking_number,
        clientName: booking.platform_contacts?.full_name ?? "Client",
        serviceName: booking.services?.name ?? "Production Session",
        startsAt: booking.starts_at,
        endsAt: booking.ends_at,
        locationLine,
        totalDueCents: booking.total_due_cents,
        amountPaidCents: booking.amount_paid_cents,
        balanceDueCents: Math.max(0, booking.total_due_cents - booking.amount_paid_cents),
        holdExpiresAt: booking.hold_expires_at,
        addons: addonsList,
      });

      const emailSubject = isVipHold
        ? `[${booking.booking_number}] 24-Hour Executive Hold — ${booking.services?.name}`
        : `[${booking.booking_number}] Confirmed: ${booking.services?.name} (${formatCincyDateTime(booking.starts_at)})`;

      await sendGmailHtml(
        accessToken,
        booking.platform_contacts?.email,
        emailSubject,
        html
      );

      // 4. Stamp Idempotency, Primary Event IDs & Linked Calendar Event IDs
      await supabase
        .from("bookings")
        .update({
          google_calendar_event_id: createdEvent.id,
          google_buffer_event_id: bufferEventId,
          confirmation_email_sent_at: new Date().toISOString(),
          metadata: {
            ...(booking.metadata ?? {}),
            linked_calendar_events: linkedCalendarEvents,
          },
        })
        .eq("id", booking.id);
    }

    // ========================================================================
    // BRANCH B: BOOKING CANCELLED -> REMOVE PRIMARY + LINKED CALENDAR EVENTS
    // ========================================================================
    if (isCancellation) {
      for (const evtId of [booking.google_calendar_event_id, booking.google_buffer_event_id]) {
        if (!evtId) continue;
        await deleteGoogleCalendarEvent(accessToken, primaryCalRaw, evtId, "all");
      }

      const linkedEvents: LinkedCalendarEvent[] = booking.metadata?.linked_calendar_events ?? [];
      for (const linked of linkedEvents) {
        if (!linked.google_calendar_id || !linked.event_id) continue;
        await deleteGoogleCalendarEvent(accessToken, linked.google_calendar_id, linked.event_id, "none");
      }

      await sendGmailHtml(
        accessToken,
        booking.platform_contacts?.email,
        `[${booking.booking_number}] Booking Cancelled — ${booking.services?.name}`,
        `<p>Your reservation (${booking.booking_number}) scheduled for ${formatCincyDateTime(booking.starts_at)} has been cancelled and removed from our studio calendar. Any applicable retainer or cancellation terms are governed by the executed Deviations Clause.</p>`
      );

      await supabase
        .from("bookings")
        .update({ cancellation_email_sent_at: new Date().toISOString() })
        .eq("id", booking.id);
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
});