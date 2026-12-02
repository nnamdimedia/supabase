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

      await supabase
        .from("payment_transactions")
        .update({
          status: "pending",
          raw_payload: pi as unknown as Record<string, unknown>,
        })
        .eq("external_payment_id", pi.id);

      if (bookingId) {
        const sixDaysFromNow = new Date(Date.now() + 6 * 24 * 3_600_000).toISOString();
        await supabase
          .from("bookings")
          .update({ hold_expires_at: sixDaysFromNow })
          .eq("id", bookingId)
          .eq("status", "checkout_hold");
      }
    }

    // 2. Funds Cleared (Card Instant or ACH / Wire Settled -> Promote Booking to Confirmed)
    if (event.type === "payment_intent.succeeded") {
      const pi = event.data.object as Stripe.PaymentIntent;
      const bookingId = pi.metadata?.booking_id;

      await supabase
        .from("payment_transactions")
        .update({
          status: "succeeded",
          vaulted_payment_method_id:
            typeof pi.payment_method === "string" ? pi.payment_method : null,
          raw_payload: pi as unknown as Record<string, unknown>,
        })
        .eq("external_payment_id", pi.id);

      if (bookingId) {
        const { data: bk } = await supabase
          .from("bookings")
          .select("amount_paid_cents")
          .eq("id", bookingId)
          .single();

        await supabase
          .from("bookings")
          .update({
            status: "confirmed",
            hold_expires_at: null,
            amount_paid_cents: (bk?.amount_paid_cents ?? 0) + pi.amount_received,
          })
          .eq("id", bookingId);
      }
    }

    // 3. ACH NSF Bounce or Card Decline
    if (event.type === "payment_intent.payment_failed") {
      const pi = event.data.object as Stripe.PaymentIntent;

      await supabase
        .from("payment_transactions")
        .update({
          status: "failed",
          raw_payload: pi as unknown as Record<string, unknown>,
        })
        .eq("external_payment_id", pi.id);
    }

    return new Response(JSON.stringify({ received: true }), {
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
