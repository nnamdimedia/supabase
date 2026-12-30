import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sendBrandEmail } from "../_shared/mailer.ts";

function formatUsd(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatCincyDateTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(iso));
}

function getEtDateKey(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(iso));
  const y = parts.find((p) => p.type === "year")?.value ?? "0000";
  const m = parts.find((p) => p.type === "month")?.value ?? "00";
  const d = parts.find((p) => p.type === "day")?.value ?? "00";
  return `${y}-${m}-${d}`;
}

function getEtTzShort(ms: number): string {
  return (
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      timeZoneName: "short",
    })
      .formatToParts(new Date(ms))
      .find((p) => p.type === "timeZoneName")?.value ?? "ET"
  );
}

function extractNoteWindows(notes?: string | null): Array<{ starts_at: string; ends_at: string }> {
  if (!notes) return [];
  const out: Array<{ starts_at: string; ends_at: string }> = [];
  const rx = /(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s*[\u2013-]\s*(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/g;
  let match: RegExpExecArray | null;
  while ((match = rx.exec(notes)) !== null) {
    out.push({ starts_at: match[1], ends_at: match[2] });
  }
  return out;
}
async function buildHoldActionUrl(
  baseUrl: string,
  secret: string,
  ref: string,
  refType: string,
  summary: string,
  action: "confirm" | "maybe" | "decline"
): Promise<string> {
  const exp = String(Date.now() + 72 * 3_600_000);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(`${ref}|${refType}|${summary}|${action}|${exp}`));
  const sig = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const params = new URLSearchParams({ action, ref, ref_type: refType, summary, exp, sig });
  return `${baseUrl}/functions/v1/hold-action?${params.toString()}`;
}
serve(async (req) => {
  const cronSecret = Deno.env.get("CRON_SECRET");
  const headerSecret = req.headers.get("x-cron-secret");
  if (!cronSecret || headerSecret !== cronSecret) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  try {
    const now = Date.now();
    const next48hIso = new Date(now + 48 * 3_600_000).toISOString();

    // 1. Upcoming Bookings in Next 48 Hours (for Pre-Departure Clearance Gate)
    const { data: upcomingBookings } = await supabase
      .from("bookings")
      .select(`
        *,
        services(name, brand, quadrant),
        platform_contacts!contact_id(full_name, email),
        corporate_accounts!company_id(net_terms_days)
      `)
      .in("status", ["confirmed", "stand_down_unpaid", "ach_clearing", "balance_delinquent", "vip_hold"])
      .gte("ends_at", new Date(now).toISOString())
      .lte("starts_at", next48hIso)
      .order("starts_at", { ascending: true });

    const redLightBookings = (upcomingBookings ?? []).filter((bk) => {
      const startsWithin24h = new Date(bk.starts_at).getTime() <= now + 24 * 3_600_000;
      if (!startsWithin24h) return false;
      const balanceDue = Math.max(0, (bk.total_due_cents ?? 0) - (bk.amount_paid_cents ?? 0));
      const hasNetTerms = Number(bk.corporate_accounts?.net_terms_days ?? 0) > 0;
      const isOverride = Boolean(bk.founder_dispatch_override);
      return (
        bk.status === "stand_down_unpaid" ||
        bk.status === "ach_clearing" ||
        bk.status === "balance_delinquent" ||
        (balanceDue > 0 && !hasNetTerms && !isOverride)
      );
    });

    // 1B. Clause 3A Meal-Break Contingency Alerts (>5h call-to-wrap in ET)
    const mealGroups = new Map<
      string,
      {
        brand: string;
        clientName: string;
        dateKey: string;
        bookingNumbers: Set<string>;
        minStartMs: number;
        maxEndMs: number;
      }
    >();

    for (const bk of upcomingBookings ?? []) {
      const brandKey = String(bk.services?.brand || bk.brand || "nmc").toLowerCase();
      const contactKey = String(bk.contact_id || bk.id);
      const clientName = String(bk.platform_contacts?.full_name || "Client");
      const wins = [
        { starts_at: bk.starts_at, ends_at: bk.ends_at },
        ...extractNoteWindows(bk.client_notes),
      ];
      for (const win of wins) {
        if (!win.starts_at || !win.ends_at) continue;
        const sMs = new Date(win.starts_at).getTime();
        const eMs = new Date(win.ends_at).getTime();
        if (Number.isNaN(sMs) || Number.isNaN(eMs) || eMs <= sMs) continue;
        const dKey = getEtDateKey(win.starts_at);
        const gKey = `${contactKey}|${brandKey}|${dKey}`;
        const existing = mealGroups.get(gKey);
        if (!existing) {
          mealGroups.set(gKey, {
            brand: brandKey,
            clientName,
            dateKey: dKey,
            bookingNumbers: new Set([String(bk.booking_number)]),
            minStartMs: sMs,
            maxEndMs: eMs,
          });
        } else {
          existing.bookingNumbers.add(String(bk.booking_number));
          if (sMs < existing.minStartMs) existing.minStartMs = sMs;
          if (eMs > existing.maxEndMs) existing.maxEndMs = eMs;
        }
      }
    }

    const mealContingencyItems = Array.from(mealGroups.values())
      .map((g) => ({
        ...g,
        spanHours: (g.maxEndMs - g.minStartMs) / 3_600_000,
        mealCutoffIso: new Date(g.minStartMs + 6 * 3_600_000).toISOString(),
        graceEndsIso: new Date(g.minStartMs + (6 * 60 + 12) * 60_000).toISOString(),
        bookingList: Array.from(g.bookingNumbers).join(", "),
      }))
      .filter((g) => g.spanHours > 5)
      .sort((a, b) => a.minStartMs - b.minStartMs);

    const tzShort = getEtTzShort(now);

    // 2. Unreviewed [?] Family Calendar Holds from v_family_calendar_review_queue
    const { data: familyQueue } = await supabase
      .from("v_family_calendar_review_queue")
      .select("*")
      .in("review_status", ["pending_review", "conflict_client_booked"])
      .order("starts_at", { ascending: true });

    // 3. Active Disputes & Delinquent Accounts
    const { data: riskBookings } = await supabase
      .from("bookings")
      .select("booking_number, status, total_due_cents, amount_paid_cents, amount_disputed_cents, late_fees_cents, platform_contacts!contact_id(full_name)")
      .or("status.eq.balance_delinquent,amount_disputed_cents.gt.0");

    // 4. Open T-24h Commitments Due Today or Overdue
    const todayDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(now));
    const { data: openCommitments } = await supabase
      .from("commitments")
      .select("title, due_date, notes")
      .eq("status", "active")
      .lte("due_date", todayDate)
      .order("due_date", { ascending: true })
      .limit(10);

    // Silent-When-Empty Gate: do not email if there is nothing actionable to consider
    const hasPendingItems =
      redLightBookings.length > 0 ||
      (familyQueue ?? []).length > 0 ||
      (riskBookings ?? []).length > 0 ||
      /* generic CRM commitments excluded per C9 */
      mealContingencyItems.length > 0;

    if (!hasPendingItems) {
      return new Response(
        JSON.stringify({
          ok: true,
          skipped: "no_pending_items",
          upcoming_48h_count: (upcomingBookings ?? []).length,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // Build Pre-Departure Clearance Banner
    const isRedLight = redLightBookings.length > 0;
    const bannerHtml = isRedLight
      ? `<div style="background:#450a0a;border:2px solid #ef4444;padding:18px;margin-bottom:24px;">
           <div style="font-size:12px;letter-spacing:2px;color:#fca5a5;font-weight:700;">PRE-DEPARTURE DISPATCH GATE</div>
           <h2 style="margin:6px 0;color:#ffffff;font-size:20px;">RED LIGHT — DO NOT PACK / DO NOT TRAVEL [${redLightBookings.length} UNSETTLED]</h2>
           <p style="margin:0;color:#fecaca;font-size:13px;">One or more calls within the next 24 hours have unsettled funds or active stand-downs. Do not mobilize until cleared in Stripe/SovereignEngine.</p>
         </div>`
      : `<div style="background:#052e16;border:2px solid #22c55e;padding:18px;margin-bottom:24px;">
           <div style="font-size:12px;letter-spacing:2px;color:#86efac;font-weight:700;">PRE-DEPARTURE DISPATCH GATE</div>
           <h2 style="margin:6px 0;color:#ffffff;font-size:20px;">GREEN LIGHT — CLEARED FOR DISPATCH [$0 UNSETTLED]</h2>
           <p style="margin:0;color:#bbf7d0;font-size:13px;">All calls within the next 24 hours are 100% settled or net-terms approved.</p>
         </div>`;

    const scheduleRows = (upcomingBookings ?? []).length === 0
      ? `<tr><td colspan="4" style="padding:12px;color:#a3a3a3;">No studio or location calls scheduled in the next 48 hours.</td></tr>`
      : (upcomingBookings ?? []).map((bk) => {
          const bal = Math.max(0, (bk.total_due_cents ?? 0) - (bk.amount_paid_cents ?? 0));
          const statusColor = bk.status === "confirmed" && bal === 0 ? "#4ade80" : "#f87171";
          return `<tr>
            <td style="padding:10px 8px;border-bottom:1px solid #262626;color:#ffffff;"><strong>${bk.booking_number}</strong><br><span style="color:#a3a3a3;font-size:12px;">${bk.services?.name} (${bk.services?.quadrant})</span></td>
            <td style="padding:10px 8px;border-bottom:1px solid #262626;color:#d4d4d4;">${bk.platform_contacts?.full_name}<br><span style="color:#a3a3a3;font-size:12px;">Zone ${bk.travel_zone ?? 0}</span></td>
            <td style="padding:10px 8px;border-bottom:1px solid #262626;color:#d4d4d4;">${formatCincyDateTime(bk.starts_at)}${(() => { const spanH = (new Date(bk.ends_at).getTime() - new Date(bk.starts_at).getTime()) / 3_600_000; if (spanH <= 5) return ""; const cutoff = formatCincyDateTime(new Date(new Date(bk.starts_at).getTime() + 6 * 3_600_000).toISOString()); return `<br><span style="color:#fbbf24;font-size:11px;">+6h Meal Cutoff: ${cutoff}</span>`; })()}</td>
            <td style="padding:10px 8px;border-bottom:1px solid #262626;text-align:right;color:${statusColor};font-weight:600;">${bk.status.toUpperCase()}<br><span style="font-size:12px;">Due: ${formatUsd(bal)}</span></td>
          </tr>`;
        }).join("");

    const supaBaseUrl = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "");
    const familyTableRows = await Promise.all(
      (familyQueue ?? []).map(async (fh) => {
        const minsLeft = fh.hold_expires_at
          ? Math.max(0, Math.round((new Date(fh.hold_expires_at).getTime() - now) / 60_000))
          : null;
        const conflictBadge = fh.has_booking_conflict
          ? `<span style="background:#991b1b;color:#fecaca;padding:2px 6px;font-size:11px;margin-left:6px;">CLIENT CONFLICT</span>`
          : "";
        const holdRef = String(fh.google_event_id || fh.external_event_id || fh.block_id || fh.id || "");
        const holdRefType = fh.google_event_id
          ? "google_event_id"
          : fh.external_event_id
          ? "external_event_id"
          : "id";
        const holdSummary = String(fh.event_summary || "Family Hold");
        const [confirmUrl, maybeUrl, declineUrl] = await Promise.all([
          buildHoldActionUrl(supaBaseUrl, cronSecret, holdRef, holdRefType, holdSummary, "confirm"),
          buildHoldActionUrl(supaBaseUrl, cronSecret, holdRef, holdRefType, holdSummary, "maybe"),
          buildHoldActionUrl(supaBaseUrl, cronSecret, holdRef, holdRefType, holdSummary, "decline"),
        ]);
        return `<tr>
          <td style="padding:10px 8px;border-bottom:1px solid #262626;color:#ffffff;">${holdSummary}${conflictBadge}<br><span style="color:#a3a3a3;font-size:11px;">${(fh.affected_resources ?? []).join(", ")}</span></td>
          <td style="padding:10px 8px;border-bottom:1px solid #262626;color:#d4d4d4;">${formatCincyDateTime(fh.starts_at)}<br><span style="color:#fbbf24;font-size:11px;">${minsLeft !== null ? `${minsLeft}m left` : "Pending"}</span></td>
          <td style="padding:10px 8px;border-bottom:1px solid #262626;text-align:right;white-space:nowrap;">
            <a href="${confirmUrl}" style="display:inline-block;background:#1E4D3B;color:#F6F5F0;padding:6px 10px;text-decoration:none;font-size:11px;font-weight:600;margin-left:4px;">Confirm [!]</a>
            <a href="${maybeUrl}" style="display:inline-block;background:#8C6D2E;color:#F6F5F0;padding:6px 10px;text-decoration:none;font-size:11px;font-weight:600;margin-left:4px;">Maybe</a>
            <a href="${declineUrl}" style="display:inline-block;background:#8B1E24;color:#F6F5F0;padding:6px 10px;text-decoration:none;font-size:11px;font-weight:600;margin-left:4px;">Decline [0]</a>
          </td>
        </tr>`;
      })
    );

    const familyRows = (familyQueue ?? []).length === 0
      ? `<p style="color:#a3a3a3;font-size:13px;">Zero unreviewed <code>[?]</code> Family Calendar holds in queue.</p>`
      : `<table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:20px;background:#141414;border:1px solid #262626;">
          <thead>
            <tr style="border-bottom:1px solid #333;color:#a3a3a3;text-align:left;">
              <th style="padding:8px;">Hold Event / Resources</th>
              <th style="padding:8px;">Window</th>
              <th style="padding:8px;text-align:right;">Action</th>
            </tr>
          </thead>
          <tbody>
            ${familyTableRows.join("")}
          </tbody>
        </table>`;

    const riskRows = (riskBookings ?? []).length === 0
      ? `<p style="color:#a3a3a3;font-size:13px;">Zero delinquent balances or active Stripe disputes.</p>`
      : `<ul style="font-size:13px;color:#fca5a5;">
          ${(riskBookings ?? []).map((rb) => {
            const bal = Math.max(0, (rb.total_due_cents ?? 0) - (rb.amount_paid_cents ?? 0));
            return `<li><strong>${rb.booking_number}</strong> (${rb.platform_contacts?.full_name}) — Status: <code>${rb.status}</code> | Unpaid: ${formatUsd(bal)} | Late Fees: ${formatUsd(rb.late_fees_cents ?? 0)} | Disputed: ${formatUsd(rb.amount_disputed_cents ?? 0)}</li>`;
          }).join("")}
        </ul>`;

    const mealContingencyRows = mealContingencyItems.length === 0
      ? `<p style="color:#a3a3a3;font-size:13px;">No productions over five (5) call-to-wrap hours in the next 48 hours.</p>`
      : `<table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:20px;background:#1a1509;border:1px solid #854d0e;">
          <thead>
            <tr style="border-bottom:1px solid #713f12;color:#fcd34d;text-align:left;">
              <th style="padding:8px;">Booking / Entity</th>
              <th style="padding:8px;">Span [Call &rarr; Wrap]</th>
              <th style="padding:8px;">+6h Meal Cutoff</th>
              <th style="padding:8px;text-align:right;">Grace / Policy</th>
            </tr>
          </thead>
          <tbody>
            ${mealContingencyItems.map((m) => {
              const isNs = m.brand.includes("nfinity");
              const multi = m.spanHours > 24;
              const cutoffText = multi
                ? "Every 6h from daily call"
                : formatCincyDateTime(m.mealCutoffIso);
              const graceText = multi
                ? "Multi-day (+12m grace/day)"
                : `Ends ${formatCincyDateTime(m.graceEndsIso)}`;
              const ruleNote = isNs
                ? "Dry-hire: Client &bull; Staffed: $25/$35/$50"
                : "$45 buyout &bull; Crew $25/$35/$50 &bull; Prin $75/$100/$125";
              return `<tr>
                <td style="padding:8px;border-bottom:1px solid #3f3011;color:#fff;"><strong>${m.bookingList}</strong><br><span style="color:#fde68a;font-size:11px;">${isNs ? "Nfinity Studios" : "Nnamdi Media"} &bull; ${m.clientName}</span></td>
                <td style="padding:8px;border-bottom:1px solid #3f3011;color:#fef3c7;">${m.spanHours.toFixed(1)} hrs<br><span style="color:#d4d4d4;font-size:11px;">${formatCincyDateTime(new Date(m.minStartMs).toISOString())}</span></td>
                <td style="padding:8px;border-bottom:1px solid #3f3011;color:#fbbf24;font-weight:600;">${cutoffText}</td>
                <td style="padding:8px;border-bottom:1px solid #3f3011;text-align:right;color:#fde68a;font-size:11px;">${graceText}<br>${ruleNote}</td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>`;

    const commitmentRows = (openCommitments ?? []).length === 0
      ? `<p style="color:#a3a3a3;font-size:13px;">No open T-24h readiness commitments due today.</p>`
      : `<ul style="font-size:13px;color:#d4d4d4;">
          ${(openCommitments ?? []).map((c) => `<li><strong>${c.title}</strong> (Due: ${c.due_date}) —${c.notes ?? ""}</li>`).join("")}
        </ul>`;

    const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#f5f5f5;">
  <div style="max-width:680px;margin:0 auto;padding:32px 24px;">
    <div style="border-bottom:1px solid #262626;padding-bottom:16px;margin-bottom:24px;">
      <div style="font-size:11px;letter-spacing:2.5px;color:#a3a3a3;">NNAMDI MEDIA GROUP // MORNING BRIEF</div>
      <h1 style="margin:8px 0 0;font-size:22px;font-weight:500;color:#ffffff;">03:00 AM ${tzShort} Pre-Departure &amp; Operations Digest</h1>
    </div>

    ${bannerHtml}

    <h3 style="font-size:14px;letter-spacing:1px;text-transform:uppercase;color:#a3a3a3;margin-bottom:10px;">1. 48-Hour Production &amp; Settlement Manifest</h3>
    <table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:26px;background:#141414;border:1px solid #262626;">
      <thead>
        <tr style="border-bottom:1px solid #333;color:#a3a3a3;text-align:left;">
          <th style="padding:10px 8px;">Booking</th>
          <th style="padding:10px 8px;">Client / Zone</th>
          <th style="padding:10px 8px;">Call Time</th>
          <th style="padding:10px 8px;text-align:right;">Gate Status</th>
        </tr>
      </thead>
      <tbody>${scheduleRows}</tbody>
    </table>

    <h3 style="font-size:14px;letter-spacing:1px;text-transform:uppercase;color:#a3a3a3;margin-bottom:10px;">2. Unreviewed [?] Family Calendar Holds [Shoot-Aware Queue]</h3>
    ${familyRows}

    <h3 style="font-size:14px;letter-spacing:1px;text-transform:uppercase;color:#a3a3a3;margin-bottom:10px;">3. Delinquencies &amp; Active Stripe Disputes</h3>
    ${riskRows}

    

    <h3 style="font-size:14px;letter-spacing:1px;text-transform:uppercase;color:#fcd34d;margin-bottom:10px;">4. Clause 3A Meal-Break Contingencies [&gt;5h Call-to-Wrap]</h3>
    ${mealContingencyRows}
  </div>
</body>
</html>`;

    const founderEmail = Deno.env.get("FOUNDER_ALERT_EMAIL") || "dm@charlesnnamdi.com";
    const subject = isRedLight
      ? `[RED LIGHT \u2014 DO NOT DISPATCH] 03:00 AM ${tzShort} Morning Digest [${redLightBookings.length} Unsettled]`
      : `[GREEN LIGHT] 03:00 AM ${tzShort} Morning Digest & [?] Hold Queue [${(familyQueue ?? []).length} Pending]`;

    const mailRes = await sendBrandEmail({
      brand: "nmc",
      category: "morning_digest",
      to: founderEmail,
      subject,
      html,
    });
    if (!mailRes.ok) {
      throw new Error(`Morning digest send failed: ${mailRes.error || "unknown error"}`);
    }

    return new Response(
      JSON.stringify({
        ok: true,
        red_light_count: redLightBookings.length,
        upcoming_48h_count: (upcomingBookings ?? []).length,
        family_review_queue_count: (familyQueue ?? []).length,
        delinquent_or_disputed_count: (riskBookings ?? []).length,
        meal_contingency_count: mealContingencyItems.length,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});