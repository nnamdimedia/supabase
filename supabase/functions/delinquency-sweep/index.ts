import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getGoogleAccessToken, toBase64Url } from "../_shared/google-auth.ts";

function formatUsd(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

async function sendEmail(to: string, subject: string, htmlBody: string) {
  const accessToken = await getGoogleAccessToken();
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
    throw new Error(`Gmail send failed: ${await res.text()}`);
  }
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
  const founderEmail = Deno.env.get("FOUNDER_ALERT_EMAIL") || "dm@charlesnnamdi.com";

  const now = Date.now();
  const summary = {
    dunning_notices_sent: 0,
    day8_late_fees_assessed: 0,
    monthly_finance_charges_assessed: 0,
    errors: [] as string[],
  };

  try {
    const { data: overdueBookings } = await supabase
      .from("bookings")
      .select(`
        *,
        services(name),
        platform_contacts!contact_id(email, full_name),
        corporate_accounts!company_id(net_terms_days)
      `)
      .in("status", ["confirmed", "completed", "balance_delinquent"])
      .lt("starts_at", new Date(now).toISOString());

    for (const bk of overdueBookings ?? []) {
      const balanceDueCents = Math.max(0, (bk.total_due_cents ?? 0) - (bk.amount_paid_cents ?? 0));
      if (balanceDueCents <= 0) continue;

      const clientEmail = bk.platform_contacts?.email;
      const clientName = bk.platform_contacts?.full_name ?? "Client";
      if (!clientEmail) continue;

      const netTermsDays = Number(bk.corporate_accounts?.net_terms_days ?? 0);
      const dueOriginMs = new Date(bk.starts_at).getTime() + netTermsDays * 86_400_000;
      const daysPastDue = Math.floor((now - dueOriginMs) / 86_400_000);
      if (daysPastDue < 1) continue;

      const portalUrl =
        bk.brand === "nfinity"
          ? "https://book.nfinitystudios.com/portal"
          : "https://portal.charlesnnamdi.com/portal";

      try {
        // 1. Day +8+: Assess 10% Late Fee (once) + 1.5% Monthly Finance Charge (every 30 days)
        if (daysPastDue >= 8) {
          let addedFeeCents = 0;
          let addedFinanceCents = 0;
          const isInitialDay8 = !bk.last_late_fee_assessed_at;

          if (isInitialDay8) {
            addedFeeCents = Math.round((bk.total_due_cents ?? 0) * 0.10);
          } else {
            const daysSinceLastAssessment =
              (now - new Date(bk.last_late_fee_assessed_at).getTime()) / 86_400_000;
            if (daysSinceLastAssessment >= 30) {
              addedFinanceCents = Math.round(balanceDueCents * 0.015);
            }
          }

          if (addedFeeCents > 0 || addedFinanceCents > 0) {
            const nextTotalDue = (bk.total_due_cents ?? 0) + addedFeeCents + addedFinanceCents;
            const nextBalanceDue = Math.max(0, nextTotalDue - (bk.amount_paid_cents ?? 0));

            await supabase
              .from("bookings")
              .update({
                status: "balance_delinquent",
                deliverables_locked: true,
                late_fees_cents: (bk.late_fees_cents ?? 0) + addedFeeCents,
                finance_charges_cents: (bk.finance_charges_cents ?? 0) + addedFinanceCents,
                total_due_cents: nextTotalDue,
                last_late_fee_assessed_at: new Date().toISOString(),
                last_dunning_sent_at: new Date().toISOString(),
              })
              .eq("id", bk.id);

            await sendEmail(
              clientEmail,
              `[DELINQUENCY & LATE FEE NOTICE] ${bk.booking_number} — Balance Past Due (Day +${daysPastDue})`,
              `<p>${clientName},</p>
               <p>Your production balance for <strong>${bk.services?.name}</strong> (${bk.booking_number}) is now <strong>${daysPastDue} days past due</strong>.</p>
               <p>Per our Production Agreement, balances unpaid beyond 7 days incur a <strong>10% late fee</strong> and accrue a <strong>1.5% monthly finance charge</strong>, and no license for use or delivery of Work is granted until payment in full is received:</p>
               <ul>
                 ${addedFeeCents > 0 ? `<li><strong>10% Contractual Late Fee Assessed:</strong> ${formatUsd(addedFeeCents)}</li>` : ""}
                 ${addedFinanceCents > 0 ? `<li><strong>1.5% Monthly Finance Charge Assessed:</strong> ${formatUsd(addedFinanceCents)}</li>` : ""}
                 <li><strong>Updated Total Balance Due:</strong> <strong>${formatUsd(nextBalanceDue)}</strong></li>
               </ul>
               <p><a href="${portalUrl}" style="display:inline-block;background:#0B0B0D;color:#F6F5F0;padding:10px 18px;text-decoration:none;font-weight:600;">Settle Balance in Client Portal →</a></p>`
            );

            await sendEmail(
              founderEmail,
              `[LATE FEE ASSESSED] ${bk.booking_number} (Day +${daysPastDue}) — New Balance ${formatUsd(nextBalanceDue)}`,
              `<p>Assessed ${addedFeeCents > 0 ? `10% late fee (${formatUsd(addedFeeCents)})` : `1.5% monthly finance charge (${formatUsd(addedFinanceCents)})`} on <strong>${bk.booking_number}</strong> (${clientName}). Deliverables remain locked.</p>`
            );

            if (addedFeeCents > 0) summary.day8_late_fees_assessed++;
            if (addedFinanceCents > 0) summary.monthly_finance_charges_assessed++;
          }
          continue;
        }

        // 2. Days 1-7 Grace / Dunning Window (Notices on Day +1, +4, +6)
        if ([1, 4, 6].includes(daysPastDue)) {
          const alreadySentToday =
            bk.last_dunning_sent_at &&
            now - new Date(bk.last_dunning_sent_at).getTime() < 20 * 3_600_000;

          if (!alreadySentToday) {
            await supabase
              .from("bookings")
              .update({
                status: "balance_delinquent",
                deliverables_locked: true,
                last_dunning_sent_at: new Date().toISOString(),
              })
              .eq("id", bk.id);

            await sendEmail(
              clientEmail,
              `[ACTION REQUIRED — DAY +${daysPastDue}] Remaining Balance Due (${bk.booking_number})`,
              `<p>${clientName},</p>
               <p>Your remaining balance of <strong>${formatUsd(balanceDueCents)}</strong> for <strong>${bk.services?.name}</strong> (${bk.booking_number}) was due on the first day of production.</p>
               <p>All retouched selects, gallery access, and commercial usage licenses remain locked until settled in full. Balances unpaid after <strong>Day +7</strong> automatically incur a <strong>10% late fee</strong> plus a <strong>1.5% monthly finance charge</strong>.</p>
               <p><a href="${portalUrl}" style="display:inline-block;background:#0B0B0D;color:#F6F5F0;padding:10px 18px;text-decoration:none;font-weight:600;">Settle Balance in Client Portal →</a></p>`
            );

            summary.dunning_notices_sent++;
          }
        }
      } catch (e) {
        summary.errors.push(`${bk.booking_number}: ${(e as Error).message}`);
      }
    }

    const didWork =
      summary.dunning_notices_sent > 0 ||
      summary.day8_late_fees_assessed > 0 ||
      summary.monthly_finance_charges_assessed > 0 ||
      summary.errors.length > 0;

    return new Response(
      JSON.stringify({
        ok: true,
        ...(didWork ? {} : { skipped: "no_pending_items" }),
        summary,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message, summary }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});