import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@17.3.0?target=deno";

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

    // 1. ACH / Bank Transfer Initiated & Clearing (Extend Hold Window to 6 Days So Slot Stays Locked)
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
          .update({ hold_expires_at: sixDaysFromNow })
          .eq("id", bookingId)
          .eq("status", "checkout_hold");
        if (bkErr) throw new Error(`bookings hold extension failed: ${bkErr.message}`);
      }
    }

    // 2. Funds Cleared (Card Instant or ACH / Wire Settled -> Promote Booking to Confirmed)
    if (event.type === "payment_intent.succeeded") {
      const pi = event.data.object as Stripe.PaymentIntent;
      const bookingId = pi.metadata?.booking_id;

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
          vaulted_payment_method_id:
            typeof pi.payment_method === "string" ? pi.payment_method : null,
          raw_payload: pi as unknown as Record<string, unknown>,
        })
        .eq("external_payment_id", pi.id);
      if (txErr) throw new Error(`payment_transactions update failed: ${txErr.message}`);

      if (bookingId) {
        const { data: bk, error: fetchErr } = await supabase
          .from("bookings")
          .select("status, amount_paid_cents, primary_resource_id, starts_at, ends_at, buffer_before_mins, buffer_after_mins, client_notes")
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
          }
        }

        const { error: updErr } = await supabase
          .from("bookings")
          .update({
            status: nextStatus,
            hold_expires_at: null,
            amount_paid_cents: nextAmountPaid,
            client_notes: nextNotes,
          })
          .eq("id", bookingId);
        if (updErr) throw new Error(`bookings confirmation update failed: ${updErr.message}`);
      }
    }

    // 3. ACH NSF Bounce or Card Decline
    if (event.type === "payment_intent.payment_failed") {
      const pi = event.data.object as Stripe.PaymentIntent;

      const { error: failErr } = await supabase
        .from("payment_transactions")
        .update({
          status: "failed",
          raw_payload: pi as unknown as Record<string, unknown>,
        })
        .eq("external_payment_id", pi.id);
      if (failErr) throw new Error(`payment_transactions failure update failed: ${failErr.message}`);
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