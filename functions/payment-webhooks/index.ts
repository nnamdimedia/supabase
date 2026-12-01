import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@16.12.0?target=deno";

serve(async (req) => {
  const url = new URL(req.url);
  const gateway = url.searchParams.get("gateway"); // ?gateway=stripe | square | paypal
  const rawBody = await req.text();

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  try {
    // ------------------------------------------------------------------------
    // 1. STRIPE WEBHOOK
    // ------------------------------------------------------------------------
    if (gateway === "stripe") {
      const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
        apiVersion: "2024-06-20",
      });
      const sig = req.headers.get("stripe-signature")!;
      const event = await stripe.webhooks.constructEventAsync(
        rawBody,
        sig,
        Deno.env.get("STRIPE_WEBHOOK_SECRET")!
      );

      if (event.type === "payment_intent.succeeded") {
        const pi = event.data.object as Stripe.PaymentIntent;
        const bookingId = pi.metadata?.booking_id;

        await supabase
          .from("payment_transactions")
          .update({
            status: "succeeded",
            vaulted_payment_method_id: typeof pi.payment_method === "string" ? pi.payment_method : null,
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

      return new Response(JSON.stringify({ received: true }), { status: 200 });
    }

    // ------------------------------------------------------------------------
    // 2. SQUARE WEBHOOK
    // ------------------------------------------------------------------------
    if (gateway === "square") {
      const payload = JSON.parse(rawBody);
      if (payload.type === "payment.updated" && payload.data?.object?.payment?.status === "COMPLETED") {
        const payment = payload.data.object.payment;

        const { data: tx } = await supabase
          .from("payment_transactions")
          .update({ status: "succeeded", raw_payload: payment })
          .eq("external_payment_id", payment.id)
          .select("booking_id, amount_cents")
          .single();

        if (tx?.booking_id) {
          const { data: bk } = await supabase
            .from("bookings")
            .select("amount_paid_cents")
            .eq("id", tx.booking_id)
            .single();

          await supabase
            .from("bookings")
            .update({
              status: "confirmed",
              hold_expires_at: null,
              amount_paid_cents: (bk?.amount_paid_cents ?? 0) + tx.amount_cents,
            })
            .eq("id", tx.booking_id);
        }
      }
      return new Response(JSON.stringify({ received: true }), { status: 200 });
    }

    // ------------------------------------------------------------------------
    // 3. PAYPAL WEBHOOK
    // ------------------------------------------------------------------------
    if (gateway === "paypal") {
      const payload = JSON.parse(rawBody);
      if (payload.event_type === "PAYMENT.CAPTURE.COMPLETED") {
        const resource = payload.resource;
        const orderId = resource.supplementary_data?.related_ids?.order_id;

        if (orderId) {
          const { data: tx } = await supabase
            .from("payment_transactions")
            .update({ status: "succeeded", raw_payload: resource })
            .eq("external_payment_id", orderId)
            .select("booking_id, amount_cents")
            .single();

          if (tx?.booking_id) {
            const { data: bk } = await supabase
              .from("bookings")
              .select("amount_paid_cents")
              .eq("id", tx.booking_id)
              .single();

            await supabase
              .from("bookings")
              .update({
                status: "confirmed",
                hold_expires_at: null,
                amount_paid_cents: (bk?.amount_paid_cents ?? 0) + tx.amount_cents,
              })
              .eq("id", tx.booking_id);
          }
        }
      }
      return new Response(JSON.stringify({ received: true }), { status: 200 });
    }

    return new Response(JSON.stringify({ error: "Unknown gateway" }), { status: 400 });
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message }), { status: 400 });
  }
});
