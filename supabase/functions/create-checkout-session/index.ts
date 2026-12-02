import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@17.3.0?target=deno";
import { calculateBookingQuote, PaymentRail, QuoteInput } from "../_shared/pricing.ts";

interface CheckoutRequest extends QuoteInput {
  email: string;
  full_name: string;
  phone?: string;
  payment_rail: PaymentRail;
  client_notes?: string;
  po_number?: string;
  terms_accepted: boolean;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
      },
    });
  }

  try {
    const body: CheckoutRequest = await req.json();

    if (!body.terms_accepted) {
      throw new Error("You must accept the non-commercial license, payment, and deviations terms.");
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const clientIp =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "0.0.0.0";

    // 1. Deterministic CRM Contact Upsert
    const { data: contactId, error: contactErr } = await supabase.rpc(
      "fn_upsert_booking_contact",
      {
        p_email: body.email,
        p_full_name: body.full_name,
        p_phone: body.phone ?? null,
      }
    );
    if (contactErr) throw contactErr;

    // 2. Recompute quote with selected rail (applies ACH perks/credits if selected)
    const quote = await calculateBookingQuote(supabase, {
      ...body,
      contact_id: contactId,
      selected_rail: body.payment_rail,
    });

    if (quote.travel.requires_custom_approval && body.mode !== "vip_hold") {
      throw new Error(
        `Zone ${quote.travel.zone} / overnight logistics require custom executive approval. Submit via Corporate VIP Hold or inquiry portal.`
      );
    }

    // 3. Enforce High-Pass Rail Cutoff & 7-Business-Day ACH Clearance Gate
    if (
      quote.deposit_due_cents > 0 &&
      !quote.payment_routing.allowed_rails.includes(body.payment_rail)
    ) {
      throw new Error(
        `Payment rail '${body.payment_rail}' is not permitted for this booking tier or lead time (${quote.business_days_until_start} business days out). Allowed rails: ${quote.payment_routing.allowed_rails.join(", ")}.`
      );
    }

    // 4. Verify travel-buffered availability & lock slot atomically
    const { data: slotFree } = await supabase.rpc("fn_check_slot_available", {
      p_resource_id: quote.service.primary_resource_id,
      p_starts_at: body.starts_at,
      p_ends_at: body.ends_at,
      p_custom_buffer_before: quote.travel.buffer_before_mins,
      p_custom_buffer_after: quote.travel.buffer_after_mins,
    });
    if (!slotFree) {
      throw new Error("Selected window (including travel & studio reset buffers) is no longer available.");
    }

    const { data: booking, error: holdErr } = await supabase.rpc(
      "fn_create_booking_hold",
      {
        p_service_id: body.service_id,
        p_contact_id: contactId,
        p_starts_at: body.starts_at,
        p_ends_at: body.ends_at,
        p_mode: body.mode ?? "checkout",
        p_prepaid_hours_to_apply: quote.prepaid_hours_used,
        p_client_notes: body.client_notes ?? null,
        p_po_number: body.po_number ?? null,
      }
    );
    if (holdErr || !booking) throw holdErr ?? new Error("Failed to lock booking slot");

    // 5. Persist paid add-ons & update booking ledger + travel buffers
    const paidAddons = quote.addons_breakdown.filter((a) => a.addon_id !== null);
    if (paidAddons.length > 0) {
      await supabase.from("booking_addons").insert(
        paidAddons.map((a) => ({
          booking_id: booking.id,
          addon_id: a.addon_id,
          quantity: a.quantity,
          unit_price_cents: a.unit_price_cents,
          total_price_cents: a.total_price_cents,
        }))
      );
    }

    const perkNote =
      body.payment_rail === "us_bank_account" && quote.ach_perk_label
        ? `[ACH INCENTIVE GRANTED: ${quote.ach_perk_label}]`
        : null;

    const mergedNotes = [body.client_notes, perkNote].filter(Boolean).join("\n");

    const { data: updatedBooking, error: updErr } = await supabase
      .from("bookings")
      .update({
        subtotal_cents:
          quote.base_subtotal_cents +
          quote.addons_total_cents +
          quote.short_notice_rush_cents,
        discount_cents:
          quote.corporate_discount_cents + quote.ach_settlement_credit_cents,
        total_due_cents: quote.total_due_cents,
        deposit_due_cents: quote.deposit_due_cents,
        buffer_before_mins: quote.travel.buffer_before_mins,
        buffer_after_mins: quote.travel.buffer_after_mins,
        location_mode: body.location_mode,
        location_address: body.location_address ?? null,
        location_is_outdoor: Boolean(body.location_is_outdoor),
        travel_zone: quote.travel.zone,
        travel_distance_miles: quote.travel.distance_miles,
        travel_duration_mins: quote.travel.duration_mins,
        travel_fee_cents: quote.travel.fee_cents,
        requires_custom_approval: quote.travel.requires_custom_approval,
        client_notes: mergedNotes || null,
        terms_accepted_at: new Date().toISOString(),
        terms_accepted_ip: clientIp,
      })
      .eq("id", booking.id)
      .select()
      .single();

    if (updErr) throw updErr;

    // 6. $0 Upfront Path (24-Hr Corporate VIP Hold, 100% Prepaid Hours, or Net Terms)
    if (quote.deposit_due_cents === 0) {
      return new Response(
        JSON.stringify({
          booking: updatedBooking,
          quote,
          payment_required: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 7. Create Stripe PaymentIntent Tailored to the Selected High-Pass Rail
    const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
      apiVersion: "2024-06-20",
    });

    const customer = await stripe.customers.create({
      email: body.email,
      name: body.full_name,
      metadata: { contact_id: contactId },
    });

    const purpose =
      quote.service.deposit_rule === "two_hour_min"
        ? "two_hour_min_deposit"
        : "retainer_deposit";

    const baseIntentParams: Stripe.PaymentIntentCreateParams = {
      amount: quote.deposit_due_cents,
      currency: "usd",
      customer: customer.id,
      description: `${updatedBooking.booking_number} — ${quote.service.name}`,
      metadata: {
        booking_id: updatedBooking.id,
        booking_number: updatedBooking.booking_number,
        contact_id: contactId,
        payment_rail: body.payment_rail,
        purpose,
      },
    };

    let paymentIntent: Stripe.PaymentIntent;

    if (body.payment_rail === "us_bank_account") {
      // Stripe ACH Direct Debit ($5.00 cap) + Financial Connections + Off-Session Mandate
      paymentIntent = await stripe.paymentIntents.create({
        ...baseIntentParams,
        payment_method_types: ["us_bank_account"],
        setup_future_usage: "off_session",
        payment_method_options: {
          us_bank_account: {
            financial_connections: {
              permissions: ["payment_method", "balances"],
            },
          },
        },
      });
    } else if (body.payment_rail === "customer_balance") {
      // Stripe Virtual Bank Account Fedwire / Bank Transfer ($8.00 flat) for $5,000+ Enterprise Tranches
      paymentIntent = await stripe.paymentIntents.create({
        ...baseIntentParams,
        payment_method_types: ["customer_balance"],
        payment_method_options: {
          customer_balance: {
            funding_type: "bank_transfer",
            bank_transfer: {
              type: "us_bank_transfer",
            },
          },
        },
      });
    } else {
      // Cards + Google Pay + Apple Pay + Off-Session Vaulting for Day-1 Balance
      paymentIntent = await stripe.paymentIntents.create({
        ...baseIntentParams,
        payment_method_types: ["card"],
        setup_future_usage: "off_session",
      });
    }

    await supabase.from("payment_transactions").insert({
      booking_id: updatedBooking.id,
      contact_id: contactId,
      company_id: updatedBooking.company_id,
      gateway: "stripe",
      purpose,
      amount_cents: quote.deposit_due_cents,
      status: "pending",
      external_payment_id: paymentIntent.id,
      external_customer_id: customer.id,
    });

    return new Response(
      JSON.stringify({
        booking: updatedBooking,
        quote,
        payment_required: true,
        gateway: "stripe",
        payment_rail: body.payment_rail,
        client_secret: paymentIntent.client_secret,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ error: (err as Error).message }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }
}); 
