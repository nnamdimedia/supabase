import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@17.3.0?target=deno";
import { getGoogleAccessToken, toBase64Url } from "../_shared/google-auth.ts";

async function sendFounderAlert(subject: string, htmlBody: string) {
  try {
    const accessToken = await getGoogleAccessToken();
    const senderEmail = Deno.env.get("BOOKING_SENDER_EMAIL") || "booking@charlesnnamdi.com";
    const founderEmail = Deno.env.get("FOUNDER_ALERT_EMAIL") || "dm@charlesnnamdi.com";
    const encodedSubject = `=?UTF-8?B?${btoa(unescape(encodeURIComponent(subject)))}?=`;

    const rawMime = [
      `From: "Nnamdi Media System" <${senderEmail}>`,
      `To: ${founderEmail}`,
      `Subject: ${encodedSubject}`,
      "MIME-Version: 1.0",
      'Content-Type: text/html; charset="UTF-8"',
      "",
      htmlBody,
    ].join("\r\n");

    await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ raw: toBase64Url(rawMime) }),
    });
  } catch (err) {
    console.error("Founder alert failed:", (err as Error).message);
  }
}

serve(async (req) => {
  const rawBody = await req.text();
  const sig = req.headers.get("stripe-signature");

  if (!sig) {
    return new Response(JSON.stringify({ error: "Missing stripe-signature header" }), {
      status: 400,
    });
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  try {
    const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
      apiVersion: "2024-06-20",
    });

    const event = await stripe.webhooks.constructEventAsync(
      rawBody,
      sig,
      Deno.env.get("STRIPE_WEBHOOK_SECRET")!
    );

    // 1. ACH / Bank Transfer Initiated & Clearing (Extend Hold Window 6 Days + Mark ach_clearing)
    if (event.type === "payment_intent.processing") {
      const pi = event.data.object as Stripe.PaymentIntent;
      const bookingId = pi.metadata?.booking_id;

      const { error: txErr } = await supabase
        .from("payment_transactions")
        .update({
          status: "pending",
          raw_payload: pi as unknown as Record<string, unknown>,
        })
        .eq("external_payment_id", pi.id);
      if (txErr) throw new Error(`payment_transactions update failed: ${txErr.message}`);

      if (bookingId) {
        const sixDaysFromNow = new Date(Date.now() + 6 * 24 * 3_600_000).toISOString();
        const { error: bkErr } = await supabase
          .from("bookings")
          .update({
            status: "ach_clearing",
            hold_expires_at: sixDaysFromNow,
          })
          .eq("id", bookingId)
          .in("status", ["checkout_hold", "vip_hold"]);
        if (bkErr) throw new Error(`bookings ACH clearing update failed: ${bkErr.message}`);
      }
    }

    // 2. Funds Cleared (Deposit, T-24h Balance, or Stand-Down Re-Mobilization Cure)
    if (event.type === "payment_intent.succeeded") {
      const pi = event.data.object as Stripe.PaymentIntent;
      const bookingId = pi.metadata?.booking_id;
      const vaultedPm = typeof pi.payment_method === "string" ? pi.payment_method : null;

      const { data: existingTx } = await supabase
        .from("payment_transactions")
        .select("status")
        .eq("external_payment_id", pi.id)
        .maybeSingle();

      const alreadySucceeded = existingTx?.status === "succeeded";

      const { error: txErr } = await supabase
        .from("payment_transactions")
        .update({
          status: "succeeded",
          vaulted_payment_method_id: vaultedPm,
          raw_payload: pi as unknown as Record<string, unknown>,
        })
        .eq("external_payment_id", pi.id);
      if (txErr) throw new Error(`payment_transactions update failed: ${txErr.message}`);

      if (bookingId) {
        const { data: bk, error: fetchErr } = await supabase
          .from("bookings")
          .select("*")
          .eq("id", bookingId)
          .single();
        if (fetchErr || !bk) throw new Error(`bookings fetch failed: ${fetchErr?.message ?? "not found"}`);

        const nextAmountPaid = alreadySucceeded
          ? (bk.amount_paid_cents ?? 0)
          : (bk.amount_paid_cents ?? 0) + pi.amount_received;

        let nextStatus = "confirmed";
        let nextNotes = bk.client_notes;

        if (bk.status === "expired") {
          const { data: slotStillFree } = await supabase.rpc("fn_check_slot_available", {
            p_resource_id: bk.primary_resource_id,
            p_starts_at: bk.starts_at,
            p_ends_at: bk.ends_at,
            p_custom_buffer_before: bk.buffer_before_mins ?? 0,
            p_custom_buffer_after: bk.buffer_after_mins ?? 30,
          });
          if (!slotStillFree) {
            nextStatus = "expired";
            const alertNote = `[ALERT: Late payment (${pi.id}) settled after hold expiry — slot no longer available; review for refund or reschedule]`;
            nextNotes = [bk.client_notes, alertNote].filter(Boolean).join("\n");
            await sendFounderAlert(
              `[ACTION REQUIRED] Late Payment on Expired Slot: ${bk.booking_number}`,
              `<p>Payment <strong>${pi.id}</strong> ($${(pi.amount_received / 100).toFixed(2)}) settled after hold expiry on <strong>${bk.booking_number}</strong>, and the slot is no longer free. Review for refund or reschedule.</p>`
            );
          }
        }

        const isFullySettled = nextAmountPaid >= (bk.total_due_cents ?? 0) && (bk.amount_disputed_cents ?? 0) === 0;

        const { error: updErr } = await supabase
          .from("bookings")
          .update({
            status: nextStatus,
            hold_expires_at: null,
            amount_paid_cents: nextAmountPaid,
            vaulted_payment_method_id: vaultedPm ?? bk.vaulted_payment_method_id,
            stripe_customer_id: typeof pi.customer === "string" ? pi.customer : bk.stripe_customer_id,
            deliverables_locked: !isFullySettled,
            active_balance_pi_id: bk.active_balance_pi_id === pi.id ? null : bk.active_balance_pi_id,
            client_notes: nextNotes,
          })
          .eq("id", bookingId);
        if (updErr) throw new Error(`bookings confirmation update failed: ${updErr.message}`);

        if (bk.status === "stand_down_unpaid" && nextStatus === "confirmed") {
          await sendFounderAlert(
            `[GREEN LIGHT — CLEARED FOR DISPATCH] ${bk.booking_number} Settled`,
            `<p><strong>${bk.booking_number}</strong> cured its stand-down balance + Expedited Production Management &amp; Re-Mobilization Fee ($${(pi.amount_received / 100).toFixed(2)}). Status restored to <strong>CONFIRMED</strong>.</p>`
          );
        }
      }
    }

    // 3. ACH NSF Bounce or Card Decline
    if (event.type === "payment_intent.payment_failed") {
      const pi = event.data.object as Stripe.PaymentIntent;
      const bookingId = pi.metadata?.booking_id;
      const failureMsg = pi.last_payment_error?.message ?? "Payment declined / ACH returned";

      const { error: failErr } = await supabase
        .from("payment_transactions")
        .update({
          status: "failed",
          raw_payload: pi as unknown as Record<string, unknown>,
        })
        .eq("external_payment_id", pi.id);
      if (failErr) throw new Error(`payment_transactions failure update failed: ${failErr.message}`);

      if (bookingId) {
        const { data: bk } = await supabase
          .from("bookings")
          .select("id, booking_number, status, client_notes")
          .eq("id", bookingId)
          .single();

        if (bk) {
          const isPreConfirm = ["checkout_hold", "vip_hold", "ach_clearing"].includes(bk.status);
          const nextStatus = isPreConfirm ? "expired" : "balance_delinquent";
          const note = `[PAYMENT FAILED (${pi.id}): ${failureMsg}]`;

          await supabase
            .from("bookings")
            .update({
              status: nextStatus,
              deliverables_locked: true,
              client_notes: [bk.client_notes, note].filter(Boolean).join("\n"),
            })
            .eq("id", bookingId);

          await sendFounderAlert(
            `[PAYMENT FAILED / BOUNCED] ${bk.booking_number} (${isPreConfirm ? "Slot Released" : "Deliverables Locked"})`,
            `<p>Payment <strong>${pi.id}</strong> failed on <strong>${bk.booking_number}</strong>: ${failureMsg}.</p><p>Booking status set to <strong>${nextStatus}</strong>.</p>`
          );
        }
      }
    }

    // 4. Chargeback / Dispute Created -> Revoke License, Lock Deliverables & Send Forensic Packet
    if (event.type === "charge.dispute.created") {
      const dispute = event.data.object as Stripe.Dispute;
      const piId = typeof dispute.payment_intent === "string" ? dispute.payment_intent : null;

      if (piId) {
        const { data: tx } = await supabase
          .from("payment_transactions")
          .select("booking_id")
          .eq("external_payment_id", piId)
          .maybeSingle();

        if (tx?.booking_id) {
          const { data: bk } = await supabase
            .from("bookings")
            .select("*, platform_contacts!contact_id(full_name, email)")
            .eq("id", tx.booking_id)
            .single();

          if (bk) {
            await supabase
              .from("bookings")
              .update({
                amount_disputed_cents: (bk.amount_disputed_cents ?? 0) + dispute.amount,
                deliverables_locked: true,
                metadata: {
                  ...(bk.metadata ?? {}),
                  license_revoked_by_dispute: true,
                  dispute_id: dispute.id,
                  dispute_reason: dispute.reason,
                  dispute_created_at: new Date().toISOString(),
                },
              })
              .eq("id", bk.id);

            await sendFounderAlert(
              `[URGENT DISPUTE / LICENSE REVOKED] ${bk.booking_number} — $${(dispute.amount / 100).toFixed(2)}`,
              `<h3>Stripe Dispute Opened (${dispute.id})</h3>
               <ul>
                 <li><strong>Booking:</strong> ${bk.booking_number} (${bk.platform_contacts?.full_name} — ${bk.platform_contacts?.email})</li>
                 <li><strong>Disputed Amount:</strong> $${(dispute.amount / 100).toFixed(2)} | <strong>Reason:</strong> ${dispute.reason}</li>
                 <li><strong>Checkout Terms Accepted At:</strong> ${bk.terms_accepted_at ?? "N/A"}</li>
                 <li><strong>Checkout Client IP:</strong> ${bk.terms_accepted_ip ?? "N/A"}</li>
               </ul>
               <p><strong>Automated Actions Taken:</strong> Deliverables hard-locked and commercial usage license flagged revoked (subject to 500% Unauthorized Use Surcharge + 150% Credit Kill Penalty if assets remain live).</p>`
            );
          }
        }
      }
    }

    // 5. Refund Recorded
    if (event.type === "charge.refunded") {
      const charge = event.data.object as Stripe.Charge;
      const piId = typeof charge.payment_intent === "string" ? charge.payment_intent : null;

      if (piId) {
        const { data: tx } = await supabase
          .from("payment_transactions")
          .select("booking_id")
          .eq("external_payment_id", piId)
          .maybeSingle();

        if (tx?.booking_id) {
          await supabase
            .from("bookings")
            .update({ amount_refunded_cents: charge.amount_refunded })
            .eq("id", tx.booking_id);
        }
      }
    }

    return new Response(JSON.stringify({ received: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    const message = (err as Error).message;
    const isSignatureError =
      message.includes("Missing stripe-signature") ||
      message.toLowerCase().includes("signature");
    return new Response(JSON.stringify({ error: message }), {
      status: isSignatureError ? 400 : 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});