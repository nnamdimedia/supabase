import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@17.3.0?target=deno";
import { getGoogleAccessToken, toBase64Url } from "../_shared/google-auth.ts";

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
  if (cronSecret && headerSecret && headerSecret !== cronSecret) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );
  const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
    apiVersion: "2024-06-20",
  });
  const founderEmail = Deno.env.get("FOUNDER_ALERT_EMAIL") || "dm@charlesnnamdi.com";

  const now = Date.now();
  const summary = {
    vip_warnings_sent: 0,
    balances_captured: 0,
    security_holds_placed: 0,
    stand_downs_triggered: 0,
    errors: [] as string[],
  };

  try {
    // ========================================================================
    // 1. VIP HOLD T-4H EXPIRATION WARNING
    // ========================================================================
    const fourHoursAhead = new Date(now + 4 * 3_600_000).toISOString();
    const { data: expiringVips } = await supabase
      .from("bookings")
      .select("*, services(name), platform_contacts!contact_id(email, full_name)")
      .eq("status", "vip_hold")
      .is("vip_warning_sent_at", null)
      .gt("hold_expires_at", new Date(now).toISOString())
      .lte("hold_expires_at", fourHoursAhead);

    for (const vip of expiringVips ?? []) {
      try {
        await sendEmail(
          vip.platform_contacts.email,
          `[ACTION REQUIRED] 24-Hour Executive Hold Expiring Soon — ${vip.booking_number}`,
          `<p>${vip.platform_contacts.full_name},</p>
           <p>Your 24-hour executive production hold for <strong>${vip.services?.name}</strong> (${vip.booking_number}) expires at <strong>${formatCincyDateTime(vip.hold_expires_at)}</strong>.</p>
           <p>Complete your retainer settlement prior to expiration to lock your production dates permanently.</p>`
        );
        await supabase
          .from("bookings")
          .update({ vip_warning_sent_at: new Date().toISOString() })
          .eq("id", vip.id);
        summary.vip_warnings_sent++;
      } catch (e) {
        summary.errors.push(`VIP warning ${vip.booking_number}: ${(e as Error).message}`);
      }
    }

    // ========================================================================
    // 2. LOAD ACTIVE CONFIRMED BOOKINGS WITHIN NEXT 6 DAYS (144 HOURS)
    // ========================================================================
    const sixDaysAhead = new Date(now + 144 * 3_600_000).toISOString();
    const { data: upcomingBookings } = await supabase
      .from("bookings")
      .select(`
        *,
        services(name, brand, quadrant),
        platform_contacts!contact_id(email, full_name),
        corporate_accounts!company_id(net_terms_days)
      `)
      .eq("status", "confirmed")
      .gt("starts_at", new Date(now).toISOString())
      .lte("starts_at", sixDaysAhead);

    for (const bk of upcomingBookings ?? []) {
      const hoursUntilStart = (new Date(bk.starts_at).getTime() - now) / 3_600_000;
      const balanceDueCents = Math.max(0, (bk.total_due_cents ?? 0) - (bk.amount_paid_cents ?? 0));
      const hasNetTerms = Number(bk.corporate_accounts?.net_terms_days ?? 0) > 0;
      const isBespoke = bk.services?.quadrant === "AB" || bk.services?.quadrant === "BB";

      // Check payment method type if vaulted
      let pmType = "card";
      if (bk.vaulted_payment_method_id) {
        try {
          const pm = await stripe.paymentMethods.retrieve(bk.vaulted_payment_method_id);
          pmType = pm.type;
        } catch {
          pmType = "card";
        }
      }

      // ----------------------------------------------------------------------
      // A. HARD T-12H STAND-DOWN GATE (e.g. 8:00 PM night before an 8:00 AM call)
      // ----------------------------------------------------------------------
      if (
        hoursUntilStart <= 12 &&
        balanceDueCents > 0 &&
        !hasNetTerms &&
        !bk.founder_dispatch_override
      ) {
        try {
          // Void any stale balance PaymentIntent so the old amount cannot be paid
          if (bk.active_balance_pi_id) {
            try {
              await stripe.paymentIntents.cancel(bk.active_balance_pi_id);
            } catch {
              // Already succeeded or terminal
            }
          }

          // Wrapped Fee = MAX($500 [AA/BA] or $2,500 [AB/BB], 30% * Total Project Value)
          const floorCents = isBespoke ? 250000 : 50000;
          const pct30Cents = Math.round((bk.total_due_cents ?? 0) * 0.30);
          const wrappedFeeCents = Math.max(floorCents, pct30Cents);

          const updatedTotalDueCents = (bk.total_due_cents ?? 0) + wrappedFeeCents;
          const cureBalanceCents = balanceDueCents + wrappedFeeCents;
          const isAirOrDeepOverland = (bk.travel_zone ?? 0) >= 3;

          let paymentLinkUrl: string | null = null;
          let newPiId: string | null = null;

          if (!isAirOrDeepOverland) {
            // Zones 0-2: Create immediate instant-settlement Checkout Session (Card 3DS / Fedwire only)
            const session = await stripe.checkout.sessions.create({
              mode: "payment",
              customer: bk.stripe_customer_id ?? undefined,
              payment_method_types: cureBalanceCents >= 500000 ? ["customer_balance"] : ["card"],
              ...(cureBalanceCents >= 100000 && cureBalanceCents < 500000
                ? {
                    payment_method_options: {
                      card: { request_three_d_secure: "any" },
                    },
                  }
                : {}),
              line_items: [
                {
                  price_data: {
                    currency: "usd",
                    product_data: {
                      name: `${bk.booking_number} — Remaining Production Balance`,
                    },
                    unit_amount: balanceDueCents,
                  },
                  quantity: 1,
                },
                {
                  price_data: {
                    currency: "usd",
                    product_data: {
                      name: "Expedited Production Management & Re-Mobilization Fee",
                    },
                    unit_amount: wrappedFeeCents,
                  },
                  quantity: 1,
                },
              ],
              payment_intent_data: {
                metadata: {
                  booking_id: bk.id,
                  booking_number: bk.booking_number,
                  contact_id: bk.contact_id,
                  purpose: "remaining_balance",
                },
              },
              success_url: "https://www.charlesnnamdi.com/portal?cure=settled",
              cancel_url: "https://www.charlesnnamdi.com/portal?cure=pending",
            });

            paymentLinkUrl = session.url;
            newPiId = typeof session.payment_intent === "string" ? session.payment_intent : null;
          }

          await supabase
            .from("bookings")
            .update({
              status: "stand_down_unpaid",
              re_mobilization_fee_cents: (bk.re_mobilization_fee_cents ?? 0) + wrappedFeeCents,
              total_due_cents: updatedTotalDueCents,
              deliverables_locked: true,
              stand_down_triggered_at: new Date().toISOString(),
              active_balance_pi_id: newPiId,
            })
            .eq("id", bk.id);

          // Client Stand-Down & Re-Mobilization Notice
          const actionBlock = isAirOrDeepOverland
            ? `<p><strong>ZONE ${bk.travel_zone} LOGISTICS RE-QUOTE REQUIRED:</strong> Because your production involves air travel, overnight hotel, or commercial kit freight, self-service checkout is locked. All airline/hotel change deltas, expedited kit freight/drayage (billed at <code>1.20x</code> inclusive of our 20% Production Management Fee), and any added 50% Travel Day Rate are due 100% upfront upon re-issue.</p>`
            : `<p><a href="${paymentLinkUrl}" style="display:inline-block;background:#ffffff;color:#0a0a0a;padding:12px 20px;text-decoration:none;font-weight:600;">Pay Updated Balance + Expedited Re-Mobilization Fee (${formatUsd(cureBalanceCents)}) Now</a></p>`;

          await sendEmail(
            bk.platform_contacts.email,
            `[PRODUCTION HOLD — ACTION REQUIRED] Stand-Down & Re-Mobilization Notice (${bk.booking_number})`,
            `<div style="background:#0a0a0a;color:#f5f5f5;padding:28px;font-family:sans-serif;">
              <h2 style="color:#ef4444;margin-top:0;">PRODUCTION STAND-DOWN &amp; EXPEDITED RE-DISPATCH NOTICE</h2>
              <p>${bk.platform_contacts.full_name},</p>
              <p>Your remaining balance for <strong>${bk.services?.name}</strong> (${bk.booking_number}) scheduled for <strong>${formatCincyDateTime(bk.starts_at)}</strong> did not clear by the required pre-production cutoff. Crew dispatch and travel mobilization are currently <strong>on hold</strong>.</p>
              <p>Releasing and re-routing crew, equipment, and travel on emergency notice incurs immediate re-sequencing and schedule-displacement costs. Restoring tomorrow's production requires immediate 100% settlement of your remaining balance plus the wrapped <strong>Expedited Production Management &amp; Re-Mobilization Fee</strong>:</p>
              <ul>
                <li><strong>Unpaid Remaining Balance:</strong> ${formatUsd(balanceDueCents)}</li>
                <li><strong>Expedited Production Management &amp; Re-Mobilization Fee:</strong> ${formatUsd(wrappedFeeCents)}</li>
                <li><strong>Immediate Total Due to Restore Dispatch:</strong> <strong>${formatUsd(cureBalanceCents)}</strong></li>
              </ul>
              ${actionBlock}
              <p style="font-size:12px;color:#a3a3a3;">If not settled in full prior to physical departure cutoff, production will not mobilize and remains subject to 100% within-7-days contractual obligations.</p>
            </div>`
          );

          // Urgent Night-Before Alert to Founder
          await sendEmail(
            founderEmail,
            `[RED LIGHT — DO NOT PACK / DO NOT DISPATCH] ${bk.booking_number} (${formatCincyDateTime(bk.starts_at)})`,
            `<h2 style="color:#ef4444;">DO NOT PACK — DO NOT TRAVEL (${bk.booking_number})</h2>
             <p><strong>Client:</strong> ${bk.platform_contacts.full_name} (${bk.platform_contacts.email})</p>
             <p><strong>Call Time:</strong> ${formatCincyDateTime(bk.starts_at)} (Zone ${bk.travel_zone})</p>
             <p><strong>Unpaid Balance:</strong> ${formatUsd(balanceDueCents)} + <strong>Wrapped Re-Mobilization Fee:</strong> ${formatUsd(wrappedFeeCents)} = <strong>${formatUsd(cureBalanceCents)}</strong></p>
             <p>Google Calendar title updated to <code>[HOLD - UNPAID - DO NOT DISPATCH]</code> and client stand-down notice sent.</p>`
          );

          summary.stand_downs_triggered++;
          continue;
        } catch (e) {
          summary.errors.push(`Stand-down ${bk.booking_number}: ${(e as Error).message}`);
          continue;
        }
      }

      // ----------------------------------------------------------------------
      // B. OFF-SESSION BALANCE CAPTURE (T-5 Bus. Days [120h] for ACH; T-24h for Card)
      // ----------------------------------------------------------------------
      const captureWindowHours = pmType === "us_bank_account" ? 120 : 25;
      if (
        hoursUntilStart <= captureWindowHours &&
        hoursUntilStart > 12 &&
        balanceDueCents > 0 &&
        !hasNetTerms &&
        bk.vaulted_payment_method_id &&
        bk.stripe_customer_id &&
        !bk.active_balance_pi_id
      ) {
        try {
          const pi = await stripe.paymentIntents.create({
            amount: balanceDueCents,
            currency: "usd",
            customer: bk.stripe_customer_id,
            payment_method: bk.vaulted_payment_method_id,
            payment_method_types: [pmType],
            off_session: true,
            confirm: true,
            description: `${bk.booking_number} — Final Production Balance`,
            metadata: {
              booking_id: bk.id,
              booking_number: bk.booking_number,
              contact_id: bk.contact_id,
              purpose: "remaining_balance",
            },
          });

          await supabase.from("payment_transactions").insert({
            booking_id: bk.id,
            contact_id: bk.contact_id,
            company_id: bk.company_id,
            gateway: "stripe",
            purpose: "remaining_balance",
            amount_cents: balanceDueCents,
            status: pi.status === "succeeded" ? "succeeded" : "pending",
            external_payment_id: pi.id,
            external_customer_id: bk.stripe_customer_id,
            vaulted_payment_method_id: bk.vaulted_payment_method_id,
          });

          await supabase
            .from("bookings")
            .update({ active_balance_pi_id: pi.id })
            .eq("id", bk.id);

          summary.balances_captured++;
        } catch (e) {
          summary.errors.push(`Off-session capture ${bk.booking_number}: ${(e as Error).message}`);
        }
      }

      // ----------------------------------------------------------------------
      // C. NFINITY STUDIOS (BA/BB) MANUAL SECURITY HOLD AT T-24H
      // ----------------------------------------------------------------------
      if (
        hoursUntilStart <= 25 &&
        hoursUntilStart > 12 &&
        bk.brand === "nfinity" &&
        (bk.security_hold_cents ?? 0) > 0 &&
        bk.security_hold_status === "unscheduled" &&
        bk.vaulted_payment_method_id &&
        bk.stripe_customer_id &&
        pmType === "card"
      ) {
        try {
          const holdPi = await stripe.paymentIntents.create({
            amount: bk.security_hold_cents,
            currency: "usd",
            customer: bk.stripe_customer_id,
            payment_method: bk.vaulted_payment_method_id,
            payment_method_types: ["card"],
            capture_method: "manual",
            off_session: true,
            confirm: true,
            description: `${bk.booking_number} — Nfinity Studios Refundable Security Hold`,
            metadata: {
              booking_id: bk.id,
              booking_number: bk.booking_number,
              contact_id: bk.contact_id,
              purpose: "security_hold",
            },
          });

          await supabase.from("payment_transactions").insert({
            booking_id: bk.id,
            contact_id: bk.contact_id,
            company_id: bk.company_id,
            gateway: "stripe",
            purpose: "security_hold",
            amount_cents: bk.security_hold_cents,
            status: "authorized",
            external_payment_id: holdPi.id,
            external_customer_id: bk.stripe_customer_id,
            vaulted_payment_method_id: bk.vaulted_payment_method_id,
          });

          await supabase
            .from("bookings")
            .update({
              security_hold_payment_intent_id: holdPi.id,
              security_hold_status: "authorized",
            })
            .eq("id", bk.id);

          summary.security_holds_placed++;
        } catch (e) {
          summary.errors.push(`Security hold ${bk.booking_number}: ${(e as Error).message}`);
        }
      }
    }

    return new Response(JSON.stringify({ ok: true, summary }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message, summary }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});