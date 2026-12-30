/**
 * @purpose Authoritative Stripe webhook handler settling AuraStage bookings/invoices, partial Fedwire receipts, and AuraStore commercial license orders.
 * @invariants Mints [NMC/NS]#[YY][MM][CODE][SEQ4] certificates idempotently, dispatches brand-isolated Resend notices, and locks deliverables on disputes or partial wires.
 * @touches bookings, payment_transactions, folios, folio_orders, platform_contacts, _shared/mailer.ts, Stripe Webhooks
 */
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@17.3.0?target=deno";
import { getStripeForBrand, getWebhookSecretForBrand } from "../_shared/stripe.ts";
import { resolveBrandSender, sendBrandEmail } from "../_shared/mailer.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY")!;
const STRIPE_WEBHOOK_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
const FOUNDER_EMAIL = Deno.env.get("FOUNDER_ALERT_EMAIL") || "dm@charlesnnamdi.com";

const NMC_MANAGING_AGENT_EMAIL =
  Deno.env.get("NMC_MANAGING_AGENT_EMAIL") || "sloane.yamaris@charlesnnamdi.com";
const NS_MANAGING_AGENT_EMAIL =
  Deno.env.get("NS_MANAGING_AGENT_EMAIL") || "concierge@nfinitystudios.com";

function parseEmailList(raw?: string | null): string[] {
  return String(raw || "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
}

function dedupeEmails(emails: string[]): string[] {
  const seen = new Map<string, string>();
  for (const raw of emails) {
    const clean = raw.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) seen.set(key, clean);
  }
  return Array.from(seen.values());
}

function getEtDateKey(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const y = parts.find((p) => p.type === "year")?.value ?? "0000";
  const m = parts.find((p) => p.type === "month")?.value ?? "00";
  const d = parts.find((p) => p.type === "day")?.value ?? "00";
  return `${y}-${m}-${d}`;
}

function formatEtDateTime(date: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

async function dispatchMealContingencyAlert(
  supabase: SupabaseClient,
  bk: {
    id: string;
    booking_number: string;
    contact_id?: string | null;
    starts_at: string;
    ends_at: string;
  },
  brand: string,
  clientInfo: { full_name?: string; email?: string } | null
): Promise<void> {
  if (!bk.starts_at || !bk.ends_at) return;

  const targetDateKey = getEtDateKey(new Date(bk.starts_at));
  const sameDayRows: Array<{
    id: string;
    booking_number: string;
    starts_at: string;
    ends_at: string;
  }> = [bk];

  if (bk.contact_id) {
    const windowStart = new Date(new Date(bk.starts_at).getTime() - 24 * 3_600_000).toISOString();
    const windowEnd = new Date(new Date(bk.ends_at).getTime() + 24 * 3_600_000).toISOString();
    const { data: siblings } = await supabase
      .from("bookings")
      .select("id, booking_number, starts_at, ends_at, status")
      .eq("contact_id", bk.contact_id)
      .eq("brand", brand)
      .neq("id", bk.id)
      .in("status", ["confirmed", "ach_clearing", "pending_payment"])
      .lt("starts_at", windowEnd)
      .gt("ends_at", windowStart);

    for (const row of siblings ?? []) {
      if (row.starts_at && getEtDateKey(new Date(row.starts_at)) === targetDateKey) {
        sameDayRows.push(row);
      }
    }
  }

  let minStartMs = Infinity;
  let maxEndMs = -Infinity;
  for (const row of sameDayRows) {
    const s = new Date(row.starts_at).getTime();
    const e = new Date(row.ends_at).getTime();
    if (Number.isNaN(s) || Number.isNaN(e)) continue;
    if (s < minStartMs) minStartMs = s;
    if (e > maxEndMs) maxEndMs = e;
  }

  if (!Number.isFinite(minStartMs) || !Number.isFinite(maxEndMs) || maxEndMs <= minStartMs) {
    return;
  }

  const spanHours = (maxEndMs - minStartMs) / 3_600_000;
  if (spanHours <= 5) return;

  const isNfinity = brand.toLowerCase().includes("nfinity");
  const recipients = dedupeEmails(
    isNfinity
      ? [
          NS_MANAGING_AGENT_EMAIL,
          FOUNDER_EMAIL,
          ...parseEmailList(Deno.env.get("NS_CREW_ALERT_EMAILS")),
        ]
      : [
          NMC_MANAGING_AGENT_EMAIL,
          FOUNDER_EMAIL,
          ...parseEmailList(Deno.env.get("NMC_CREW_ALERT_EMAILS")),
        ]
  );

  if (recipients.length === 0) return;

  const entity = resolveBrandSender(brand);
  const mealCutoffDt = new Date(minStartMs + 6 * 3_600_000);
  const graceCutoffDt = new Date(mealCutoffDt.getTime() + 12 * 60_000);
  const bookingList = sameDayRows.map((r) => r.booking_number).join(", ");
  const isMultiDay = spanHours > 24;

  const scheduleSummaryHtml = isMultiDay
    ? `<li><strong>Production Span:</strong> Multi-day engagement (${spanHours.toFixed(1)} total elapsed hrs) &mdash; enforce 30-min meal break every 6 hrs from each day&apos;s Earliest Call Time</li>`
    : `<li><strong>Call-to-Wrap Span:</strong> ${spanHours.toFixed(1)} hrs (${sameDayRows.length} ${sameDayRows.length === 1 ? "session" : "sessions"})</li>
       <li><strong>6-Hour Meal Break Cutoff:</strong> ${formatEtDateTime(mealCutoffDt)}</li>
       <li><strong>12-Min Courtesy Grace Ends:</strong> ${formatEtDateTime(graceCutoffDt)}</li>`;

  const penaltySummaryHtml = isNfinity
    ? `<p style="font-size:12.5px;margin:12px 0 0;"><strong>Dry-Hire vs. Staffed Contingency:</strong> Unstaffed Stage 08 rentals leave crew meals and penalties with Client (Producer of Record). If Nfinity personnel are on call (Stage Manager / Studio Assistant / overnight Concierge), confirm catering or $45.00 buyout/person and enforce the 30-min break before Hour 6 (Support Crew penalties: $25 / $35 / $50 per 30-min interval or fraction).</p>`
    : `<p style="font-size:12.5px;margin:12px 0 0;"><strong>Action Required &mdash; Catering &amp; Escalator:</strong> Confirm on-set hot meal (dietary needs 24 hrs prior) or $45.00/crew buyout plus uninterrupted 30-min seated break (60 min if uncatered). Missed-break penalties per 30-min interval (or fraction): <strong>Support Crew / HMU / Stylist $25 / $35 / $50</strong> &bull; <strong>Principal / Shooting Station $75 / $100 / $125</strong> (in addition to base, 1.5&times;, 2.0&times;, and OT).</p>`;

  await sendBrandEmail({
    brand,
    category: "meal_contingency_alert",
    to: recipients,
    subject: `[MEAL CONTINGENCY >5H] ${bookingList} (${targetDateKey})`,
    referenceCode: bk.booking_number,
    idempotencyKey: `meal-contingency-${bk.id}-${Math.round(spanHours * 10)}`,
    html: `<div style="font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;max-width:620px;color:#111;line-height:1.6;">
      <p style="font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#A14B00;margin:0 0 6px;">INTERNAL OPERATIONS ALERT &bull; CLAUSE 3A CONTINGENCY</p>
      <h2 style="margin:0 0 12px;">${bookingList}</h2>
      <p style="margin:0 0 12px;">A confirmed <strong>${entity.displayBrand}</strong> production exceeds the five (5) hour continuous call-to-wrap threshold. Personnel and managing agent are notified for break and catering scheduling.</p>
      <ul style="margin:0 0 12px;padding-left:18px;font-size:13px;">
        <li><strong>Client:</strong> ${clientInfo?.full_name ?? "Client"} (${clientInfo?.email ?? "no email on file"})</li>
        <li><strong>Earliest Call Time:</strong> ${formatEtDateTime(new Date(minStartMs))}</li>
        <li><strong>Latest Production Wrap:</strong> ${formatEtDateTime(new Date(maxEndMs))}</li>
        ${scheduleSummaryHtml}
      </ul>
      ${penaltySummaryHtml}
      <p style="font-size:11px;color:#666;margin:14px 0 0;">Internal notice only &bull; ${entity.legalName}</p>
    </div>`,
  });
}

export function mintLicenseCertificateId(
  brand: string,
  slugOrCode: string,
  orderId: string,
  issuedAtIso?: string
): string {
  const prefix = brand === "nfinity" ? "NS" : "NMC";
  const dt = issuedAtIso ? new Date(issuedAtIso) : new Date();
  const yy = String(dt.getUTCFullYear()).slice(-2);
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const cleanCode = (slugOrCode || "WORK")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 4)
    .padEnd(4, "X");
  const seq4 = orderId.replace(/-/g, "").slice(0, 4).toUpperCase().padEnd(4, "0");
  return `${prefix}#${yy}${mm}${cleanCode}${seq4}`;
}

async function settleFolioLicenseOrder(
  supabase: SupabaseClient,
  folioOrderId: string,
  paymentIntentId: string | null,
  amountReceivedCents: number
): Promise<void> {
  const { data: order, error: ordErr } = await supabase
    .from("folio_orders")
    .select("*, folios(*), folio_license_tiers(*), platform_contacts(full_name, email)")
    .eq("id", folioOrderId)
    .single();

  if (ordErr || !order) {
    console.error("folio_order not found for webhook:", folioOrderId, ordErr);
    return;
  }

  if (order.status === "paid" && order.license_certificate_number) {
    return;
  }

  const folio = order.folios as Record<string, unknown> | null;
  const tier = order.folio_license_tiers as Record<string, unknown> | null;
  const contact = order.platform_contacts as { full_name?: string; email?: string } | null;

  const brand = String(folio?.brand || "nmc");
  const nowIso = new Date().toISOString();
  const certId =
    order.license_certificate_number ||
    mintLicenseCertificateId(brand, String(folio?.slug || "WORK"), order.id, nowIso);
  const entity = resolveBrandSender(brand);

  await supabase
    .from("folio_orders")
    .update({
      status: "paid",
      stripe_payment_intent_id: paymentIntentId ?? order.stripe_payment_intent_id,
      license_certificate_number: certId,
      issued_at: nowIso,
    })
    .eq("id", order.id);

  if (folio?.id) {
    const existingLog = Array.isArray(folio.delivery_audit_log) ? folio.delivery_audit_log : [];
    await supabase
      .from("folios")
      .update({
        downloads_unlocked: true,
        delivery_audit_log: [
          ...existingLog,
          {
            timestamp: nowIso,
            action: "license_issued",
            certificate_id: certId,
            folio_order_id: order.id,
            amount_cents: amountReceivedCents || order.amount_cents,
          },
        ],
        updated_at: nowIso,
      })
      .eq("id", folio.id);
  }

  if (contact?.email) {
    const scope = (order.license_scope as Record<string, unknown>) || {};
    const creditLine = scope.credit_kill_fee_applied
      ? "Creator Credit Waived — Credit Kill Rider Executed"
      : brand === "nfinity"
      ? "Credit Required: © Nfinity Studios"
      : "Credit Required: © Nnamdi Media";

    await sendBrandEmail({
      brand,
      category: "license_certificate",
      to: contact.email,
      cc: contact.email.toLowerCase() !== FOUNDER_EMAIL.toLowerCase() ? [FOUNDER_EMAIL] : undefined,
      subject: `AuraFolio ${certId} | Official Usage License Instrument`,
      referenceCode: certId,
      idempotencyKey: `cert-${order.id}`,
      html: `<div style="font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;max-width:620px;color:#111;line-height:1.65;">
        <p style="font-size:10px;letter-spacing:0.2em;text-transform:uppercase;color:#666;">OFFICIAL COMMERCIAL USAGE LICENSE INSTRUMENT</p>
        <h2 style="margin:4px 0 14px;">${certId}</h2>
        <p>Your settlement has been recorded, and your commercial usage instrument, (<strong>${certId}</strong>), is now active within your private Viewing Galleria. All underlying copyright remains vested with <strong>${entity.legalName}</strong>.</p>
        <div style="padding:14px 16px;border:1px solid #DDD;background:#FAF9F6;margin:16px 0;font-size:13px;">
          <div><strong>Licensor:</strong> ${entity.legalName}</div>
          <div><strong>Licensee:</strong> ${contact.full_name ?? contact.email}</div>
          <div><strong>Covered Galleria / Work:</strong> ${folio?.title ?? "Archival Folio"}</div>
          <div><strong>Granted Scope:</strong> ${tier?.label ?? "Commercial License"} — ${tier?.usage_terms ?? ""}</div>
          <div><strong>Attribution Status:</strong> ${creditLine}</div>
          <div><strong>Settlement Cleared:</strong> $${((amountReceivedCents || order.amount_cents) / 100).toFixed(2)} USD (All sales final)</div>
        </div>
        <p style="font-size:12px;color:#555;">Any unauthorized use beyond the licensed scope above incurs a 500% surcharge; unauthorized credit or watermark removal incurs a 150% Credit Kill Penalty.</p>
        <p style="font-size:12px;font-weight:700;margin-top:18px;">ISSUED &amp; EXECUTED BY: ${entity.executionLine}</p>
      </div>`,
    });
  }
}

async function settleBookingPayment(
  supabase: SupabaseClient,
  bookingId: string,
  paymentIntentId: string,
  amountReceivedCents: number
): Promise<void> {
  const { data: bk, error: bkErr } = await supabase
    .from("bookings")
    .select("*")
    .eq("id", bookingId)
    .single();

  if (bkErr || !bk) {
    console.error("Booking not found for webhook:", bookingId, bkErr);
    return;
  }

  const { data: tx } = await supabase
    .from("payment_transactions")
    .select("id, status")
    .eq("external_payment_id", paymentIntentId)
    .maybeSingle();

  if (tx?.status === "succeeded") {
    return;
  }

  if (tx?.id) {
    await supabase
      .from("payment_transactions")
      .update({ status: "succeeded", updated_at: new Date().toISOString() })
      .eq("id", tx.id);
  }

  const brand = String(bk.brand || "nmc");
  const entity = resolveBrandSender(brand);
  const nextAmountPaid = (bk.amount_paid_cents ?? 0) + amountReceivedCents;
  const isFullyPaid = nextAmountPaid >= (bk.total_due_cents ?? 0);
  const nextStatus =
    bk.status === "checkout_hold" || bk.status === "pending_payment" || bk.status === "ach_clearing"
      ? "confirmed"
      : bk.status;

  await supabase
    .from("bookings")
    .update({
      status: nextStatus,
      amount_paid_cents: nextAmountPaid,
      hold_expires_at: nextStatus === "confirmed" ? null : bk.hold_expires_at,
      deliverables_locked:
        isFullyPaid && (bk.amount_disputed_cents ?? 0) === 0 ? false : bk.deliverables_locked,
      updated_at: new Date().toISOString(),
    })
    .eq("id", bk.id);

  // A. First-to-Settle Atomic Superseding of Unpaid Holds on the Same Window
  if (nextStatus === "confirmed") {
    const { data: competingHolds } = await supabase
      .from("bookings")
      .select("id, booking_number, brand, platform_contacts!contact_id(full_name, email)")
      .eq("primary_resource_id", bk.primary_resource_id)
      .neq("id", bk.id)
      .in("status", ["checkout_hold", "pending_payment"])
      .lt("starts_at", bk.ends_at)
      .gt("ends_at", bk.starts_at);

    for (const hold of competingHolds ?? []) {
      await supabase
        .from("bookings")
        .update({
          status: "superseded",
          client_notes: `[SUPERSEDED: Another client secured this window first]`,
        })
        .eq("id", hold.id);

      const contact = hold.platform_contacts as { full_name?: string; email?: string } | null;
      if (contact?.email) {
        await sendBrandEmail({
          brand: String(hold.brand || brand),
          category: "hold_superseded",
          to: contact.email,
          subject: `Session Window Claimed — ${hold.booking_number}`,
          referenceCode: hold.booking_number,
          idempotencyKey: `superseded-${hold.id}`,
          html: `<div style="font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;max-width:580px;color:#111;line-height:1.65;">
            <p>${contact.full_name ?? "Client"},</p>
            <p>Your requested session at Nfinity Studios has been claimed by another production. Reservations remain open until confirmed; thus, we invite you to select an alternate session at your convenience.</p>
          </div>`,
        });
      }
    }

    // B. Automated Closed-Invoice / Paid Receipt Dispatch
    const { data: clientInfo } = await supabase
      .from("platform_contacts")
      .select("full_name, email")
      .eq("id", bk.contact_id)
      .maybeSingle();

    if (clientInfo?.email) {
      const remainingCents = Math.max(0, (bk.total_due_cents ?? 0) - nextAmountPaid);
      await sendBrandEmail({
        brand,
        category: "booking_receipt",
        to: clientInfo.email,
        cc: clientInfo.email.toLowerCase() !== FOUNDER_EMAIL.toLowerCase() ? [FOUNDER_EMAIL] : undefined,
        subject: `Settlement Recorded & Reservation Confirmed — ${bk.booking_number}`,
        referenceCode: bk.booking_number,
        idempotencyKey: `receipt-${paymentIntentId}`,
        html: `<div style="font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;max-width:600px;color:#111;line-height:1.65;">
          <p style="font-size:10px;letter-spacing:0.2em;text-transform:uppercase;color:#666;">OFFICIAL SETTLEMENT RECEIPT · ${entity.legalName}</p>
          <h2 style="margin:4px 0 14px;">${bk.booking_number}</h2>
          <p>${clientInfo.full_name}, your settlement of <strong>$${(amountReceivedCents / 100).toFixed(2)}</strong> has been recorded.</p>
          <ul>
            <li><strong>Total Production Value:</strong> $${((bk.total_due_cents ?? 0) / 100).toFixed(2)}</li>
            <li><strong>Total Paid to Date:</strong> $${(nextAmountPaid / 100).toFixed(2)}</li>
            <li><strong>Remaining Balance:</strong> $${(remainingCents / 100).toFixed(2)}</li>
          </ul>
          <p style="font-size:12px;color:#555;">All sales are final. Remaining balances are due on or before the first day of production and auto-capture forty-eight (48) hours prior to call time. All underlying copyright remains vested with ${entity.legalName}; no license for use or master delivery is granted until payment in full is received.</p>
          <p style="font-size:12px;font-weight:700;margin-top:16px;">${entity.executionLine}</p>
        </div>`,
      });
    }

    // C. Internal Clause 3A Meal-Break & Penalty Contingency Alert (>5h call-to-wrap)
    await dispatchMealContingencyAlert(supabase, bk, brand, clientInfo);
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { status: 200 });
  }

  try {
    const rawBody = await req.text();
    const brandHint = new URL(req.url).searchParams.get("brand");
    const stripe = getStripeForBrand(brandHint);
    const sig = req.headers.get("stripe-signature");

    const candidateSecrets = Array.from(
      new Set(
        [
          brandHint ? getWebhookSecretForBrand(brandHint) : "",
          Deno.env.get("STRIPE_WEBHOOK_SECRET_NMC") ?? "",
          Deno.env.get("STRIPE_WEBHOOK_SECRET_NS") ?? "",
          STRIPE_WEBHOOK_SECRET,
        ].filter((s) => s && s.trim().length > 0)
      )
    );

    let event: Stripe.Event | null = null;
    if (candidateSecrets.length > 0 && sig) {
      let lastErr: unknown = null;
      for (const sec of candidateSecrets) {
        try {
          event = await stripe.webhooks.constructEventAsync(rawBody, sig, sec);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!event) {
        throw lastErr instanceof Error ? lastErr : new Error("Invalid Stripe webhook signature.");
      }
    } else {
      event = JSON.parse(rawBody) as Stripe.Event;
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        const folioOrderId = session.metadata?.folio_order_id;
        if (folioOrderId && session.payment_status === "paid") {
          const piId =
            typeof session.payment_intent === "string"
              ? session.payment_intent
              : session.payment_intent?.id ?? null;
          await settleFolioLicenseOrder(supabase, folioOrderId, piId, session.amount_total ?? 0);
        }
        break;
      }

      case "payment_intent.partially_funded": {
        const pi = event.data.object as Stripe.PaymentIntent;
        const bookingId = pi.metadata?.booking_id;
        const received = pi.amount_received ?? 0;
        if (bookingId && received > 0) {
          const { data: bk } = await supabase
            .from("bookings")
            .select("booking_number, brand, total_due_cents, amount_paid_cents")
            .eq("id", bookingId)
            .maybeSingle();
          if (bk) {
            const updatedPaid = Math.max(bk.amount_paid_cents ?? 0, received);
            const shortfall = Math.max(0, (bk.total_due_cents ?? 0) - updatedPaid);
            await supabase
              .from("bookings")
              .update({
                amount_paid_cents: updatedPaid,
                deliverables_locked: true,
                updated_at: new Date().toISOString(),
              })
              .eq("id", bookingId);

            await sendBrandEmail({
              brand: String(bk.brand || "nmc"),
              category: "partial_wire_alert",
              to: FOUNDER_EMAIL,
              subject: `[PARTIAL WIRE RECEIVED] ${bk.booking_number} ($${(shortfall / 100).toFixed(2)} Shortfall)`,
              referenceCode: bk.booking_number,
              html: `<p>A partial bank transfer of <strong>$${(received / 100).toFixed(2)}</strong> was recorded on <strong>${bk.booking_number}</strong>. Remaining shortfall: <strong>$${(shortfall / 100).toFixed(2)}</strong>. Deliverables remain locked until 100% clears.</p>`,
            });
          }
        }
        break;
      }

      case "payment_intent.succeeded": {
        const pi = event.data.object as Stripe.PaymentIntent;
        const folioOrderId = pi.metadata?.folio_order_id;
        const bookingId = pi.metadata?.booking_id;

        if (folioOrderId) {
          await settleFolioLicenseOrder(supabase, folioOrderId, pi.id, pi.amount_received || pi.amount);
        }
        if (bookingId) {
          await settleBookingPayment(supabase, bookingId, pi.id, pi.amount_received || pi.amount);
        }
        break;
      }

      case "payment_intent.payment_failed": {
        const pi = event.data.object as Stripe.PaymentIntent;
        if (pi.metadata?.folio_order_id) {
          await supabase
            .from("folio_orders")
            .update({ status: "failed" })
            .eq("id", pi.metadata.folio_order_id);
        }
        await supabase
          .from("payment_transactions")
          .update({ status: "failed" })
          .eq("external_payment_id", pi.id);
        break;
      }

      case "invoice.paid": {
        const inv = event.data.object as Stripe.Invoice;
        const bookingId = inv.metadata?.booking_id;
        if (bookingId) {
          await supabase
            .from("bookings")
            .update({
              status: "confirmed",
              amount_paid_cents: inv.amount_paid ?? inv.total ?? 0,
              deliverables_locked: false,
              updated_at: new Date().toISOString(),
            })
            .eq("id", bookingId);
        }
        break;
      }

      case "charge.dispute.created": {
        const dispute = event.data.object as Stripe.Dispute;
        const piId =
          typeof dispute.payment_intent === "string"
            ? dispute.payment_intent
            : dispute.payment_intent?.id;

        if (piId) {
          const { data: order } = await supabase
            .from("folio_orders")
            .select("id, folio_id")
            .eq("stripe_payment_intent_id", piId)
            .maybeSingle();

          if (order) {
            await supabase.from("folio_orders").update({ status: "disputed" }).eq("id", order.id);
            await supabase.from("folios").update({ downloads_unlocked: false }).eq("id", order.folio_id);
          }

          const { data: tx } = await supabase
            .from("payment_transactions")
            .select("booking_id")
            .eq("external_payment_id", piId)
            .maybeSingle();

          if (tx?.booking_id) {
            await supabase
              .from("bookings")
              .update({
                status: "balance_delinquent",
                deliverables_locked: true,
                amount_disputed_cents: dispute.amount ?? 0,
              })
              .eq("id", tx.booking_id);
          }

          await sendBrandEmail({
            brand: "nmc",
            category: "dispute_lockdown",
            to: FOUNDER_EMAIL,
            subject: `[DISPUTE LOCKDOWN TRIGGERED] PaymentIntent ${piId}`,
            referenceCode: piId,
            html: `<p>A Stripe dispute of <strong>$${((dispute.amount ?? 0) / 100).toFixed(2)}</strong> was opened on <code>${piId}</code>. Deliverables and master downloads have been locked automatically.</p>`,
          });
        }
        break;
      }
    }

    return new Response(JSON.stringify({ received: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("payment-webhooks error:", err);
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }
});