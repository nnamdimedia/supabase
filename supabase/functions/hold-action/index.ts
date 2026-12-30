/**
 * @purpose HMAC-signed one-tap handler for Morning Digest [?] Family Calendar hold decisions [Confirm / Maybe / Decline].
 * @invariants Verifies CRON_SECRET HMAC-SHA256 + 72h expiry, updates public.resource_blocks atomically, and optionally syncs Family Calendar summary prefix.
 * @touches public.resource_blocks, _shared/google-auth.ts
 */
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getGoogleAccessToken } from "../_shared/google-auth.ts";

function formatDmyCaps(input: Date): string {
  const months = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"];
  return `${String(input.getDate()).padStart(2, "0")} ${months[input.getMonth()]} ${input.getFullYear()}`;
}

async function computeHmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function flipPrefix(summary: string, nextPrefix: "[!]" | "[0]"): string {
  const clean = (summary || "Family Hold").trim();
  if (/^\[\?\]\s*/.test(clean)) return clean.replace(/^\[\?\]\s*/, `${nextPrefix} `);
  if (/^\[[!0]\]\s*/.test(clean)) return clean.replace(/^\[[!0]\]\s*/, `${nextPrefix} `);
  return `${nextPrefix} ${clean}`;
}

function renderHtml(title: string, badge: string, accent: string, detail: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} | Nnamdi Media Operations</title>
</head>
<body style="margin:0;padding:36px 20px;background:#0B0B0D;color:#F6F5F0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:520px;margin:0 auto;background:#141418;border:1px solid #26262B;padding:28px;">
    <div style="font-family:ui-monospace,Menlo,monospace;font-size:10px;letter-spacing:0.2em;color:#9E9C95;text-transform:uppercase;">NNAMDI MEDIA GROUP // HOLD ACTION</div>
    <div style="display:inline-block;margin-top:14px;padding:5px 10px;border:1px solid ${accent};color:${accent};font-family:ui-monospace,Menlo,monospace;font-size:11px;font-weight:700;letter-spacing:0.12em;">${badge}</div>
    <h1 style="margin:14px 0 10px;font-size:22px;font-weight:600;color:#F6F5F0;">${title}</h1>
    <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#C8C6BE;">${detail}</p>
    <div style="padding-top:14px;border-top:1px solid #26262B;font-family:ui-monospace,Menlo,monospace;font-size:10px;color:#9E9C95;">
      RECORDED: ${formatDmyCaps(new Date())} &middot; SOVEREIGN ENGINE
    </div>
  </div>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

serve(async (req) => {
  try {
    const url = new URL(req.url);
    const action = (url.searchParams.get("action") || "").toLowerCase();
    const ref = url.searchParams.get("ref") || "";
    const refType = url.searchParams.get("ref_type") || "google_event_id";
    const summary = url.searchParams.get("summary") || "Family Calendar Hold";
    const expStr = url.searchParams.get("exp") || "0";
    const sig = url.searchParams.get("sig") || "";

    if (!["confirm", "maybe", "decline"].includes(action)) {
      return renderHtml("Invalid Hold Action", "REJECTED", "#D65C63", "Unsupported action requested.");
    }

    const secret = Deno.env.get("CRON_SECRET") || "";
    if (!secret) {
      return renderHtml("Server Configuration Error", "ERROR", "#D65C63", "Missing CRON_SECRET.");
    }

    const expMs = Number(expStr);
    if (!Number.isFinite(expMs) || Date.now() > expMs) {
      return renderHtml("Link Expired", "EXPIRED", "#D4824A", "This 72-hour hold link has expired. Manage the event inside Google Calendar or /operations.");
    }

    const expected = await computeHmacHex(secret, `${ref}|${refType}|${summary}|${action}|${expStr}`);
    if (sig !== expected) {
      return renderHtml("Unauthorized Request", "INVALID SIGNATURE", "#D65C63", "Cryptographic verification failed.");
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    let query = supabase.from("resource_blocks").select("id, google_event_id, summary, status, review_status");
    if (ref && refType === "google_event_id") {
      query = query.eq("google_event_id", ref);
    } else if (ref && refType === "external_event_id") {
      query = query.eq("external_event_id", ref);
    } else if (ref && refType === "id") {
      query = query.eq("id", ref);
    } else {
      query = query.eq("summary", summary).in("review_status", ["pending_review", "conflict_client_booked"]);
    }

    const { data: rows, error: findErr } = await query;
    if (findErr) throw findErr;
    const ids = (rows ?? []).map((r) => r.id);
    const gcalEventId = (rows ?? []).find((r) => r.google_event_id)?.google_event_id || (refType === "google_event_id" ? ref : null);

    if (ids.length === 0) {
      return renderHtml(
        "Hold Already Resolved",
        "NO PENDING BLOCKS",
        "#C9A96E",
        `No active pending hold matched "${summary}". It may have already been confirmed or released.`
      );
    }

    let gcalNote = "";
    const familyCalId = Deno.env.get("FAMILY_CALENDAR_ID") || "";

    if (action === "confirm") {
      const nextSummary = flipPrefix(summary, "[!]");
      await supabase
        .from("resource_blocks")
        .update({
          status: "active",
          review_status: "not_required",
          hold_expires_at: null,
          summary: nextSummary,
        })
        .in("id", ids);

      if (familyCalId && gcalEventId) {
        try {
          const token = await getGoogleAccessToken();
          const res = await fetch(
            `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(familyCalId)}/events/${encodeURIComponent(gcalEventId)}`,
            {
              method: "PATCH",
              headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
              body: JSON.stringify({ summary: nextSummary }),
            }
          );
          if (res.ok) gcalNote = " Google Calendar title flipped to [!].";
        } catch {
          // non-fatal
        }
      }

      return renderHtml(
        "Hold Confirmed",
        "CONFIRMED [!]",
        "#5BA082",
        `Locked "${nextSummary}" across ${ids.length} resource block[s]. Calendar remains blocked for paying bookings.${gcalNote}`
      );
    }

    if (action === "maybe") {
      const extendedIso = new Date(Date.now() + 24 * 3_600_000).toISOString();
      await supabase
        .from("resource_blocks")
        .update({
          status: "active",
          review_status: "pending_review",
          hold_expires_at: extendedIso,
        })
        .in("id", ids);

      return renderHtml(
        "Soft Hold Extended [+24 Hours]",
        "MAYBE [EXTENDED]",
        "#C9A96E",
        `Kept "${summary}" on soft hold across ${ids.length} resource block[s] and extended auto-release by twenty-four (24) hours.`
      );
    }

    // action === "decline"
    const releasedSummary = flipPrefix(summary, "[0]");
    await supabase
      .from("resource_blocks")
      .update({
        status: "cancelled",
        review_status: "not_required",
        hold_expires_at: null,
        summary: releasedSummary,
      })
      .in("id", ids);

    if (familyCalId && gcalEventId) {
      try {
        const token = await getGoogleAccessToken();
        const res = await fetch(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(familyCalId)}/events/${encodeURIComponent(gcalEventId)}`,
          {
            method: "PATCH",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ summary: releasedSummary }),
          }
        );
        if (res.ok) gcalNote = " Google Calendar title flipped to [0].";
      } catch {
        // non-fatal
      }
    }

    return renderHtml(
      "Hold Declined & Released",
      "RELEASED [0]",
      "#D65C63",
      `Released "${releasedSummary}" across ${ids.length} resource block[s]. Stage 08 and Principal availability are now open for live bookings.${gcalNote}`
    );
  } catch (err) {
    return renderHtml("Hold Action Failed", "ERROR", "#D65C63", err instanceof Error ? err.message : String(err));
  }
});