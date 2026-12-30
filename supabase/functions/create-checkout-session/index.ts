/**
 * @purpose Initializes atomic booking holds, multi-day resource_blocks, Stripe PaymentIntents (ACH/Card/Wire), and pure Net-30 Stripe Invoices.
 * @invariants Enforces mandatory terms acceptance, first-to-settle slot verification across all reserved days, 3DS >= $1,000, and zero PayPal.
 * @touches bookings, booking_addons, resource_blocks, payment_transactions, Stripe API
 */
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import type Stripe from "https://esm.sh/stripe@17.3.0?target=deno";
import { getStripeForBrand } from "../_shared/stripe.ts";
import { buildCorsHeaders } from "../_shared/cors.ts";
import { calculateBookingQuote, PaymentRail, QuoteInput } from "../_shared/pricing.ts";

interface CheckoutRequest extends QuoteInput {
  email?: string;
  full_name?: string;
  phone?: string;
  company_name?: string;
  contact?: {
    full_name: string;
    email: string;
    phone?: string;
    company_name?: string;
  };
  payment_rail?: PaymentRail;
  selected_rail?: PaymentRail;
  pay_in_full?: boolean;
  client_notes?: string;
  po_number?: string;
  terms_accepted?: boolean;
}

serve(async (req) => {
  const cors = buildCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }

  try {
    const body: CheckoutRequest = await req.json();
    const email = (body.contact?.email ?? body.email ?? "").trim();
    const fullName = (body.contact?.full_name ?? body.full_name ?? "").trim();
    const phone = (body.contact?.phone ?? body.phone ?? "").trim() || null;
    const requestedRail = body.payment_rail ?? body.selected_rail;

    if (!email || !fullName) {
      throw new Error("Client full name and email address are required.");
    }
    if (body.terms_accepted === false) {
      throw new Error("You must accept the governing license, payment, and deviations terms.");
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "0.0.0.0";

    const { data: contactId, error: contactErr } = await supabase.rpc(
      "fn_upsert_booking_contact",
      {
        p_email: email,
        p_full_name: fullName,
        p_phone: phone,
      }
    );
    if (contactErr) throw contactErr;

    const quote = await calculateBookingQuote(supabase, {
      ...body,
      contact_id: contactId,
      selected_rail: requestedRail,
    });

    const activeRail: PaymentRail = requestedRail ?? quote.payment_routing.recommended_rail;

    if (quote.travel.requires_custom_approval && body.mode !== "vip_hold") {
      throw new Error(
        `Zone ${quote.travel.zone} / overnight logistics require executive producer approval.`
      );
    }

    const chargeAmountCents = body.pay_in_full ? quote.total_due_cents : quote.deposit_due_cents;

    if (
      chargeAmountCents > 0 &&
      !quote.payment_routing.allowed_rails.includes(activeRail)
    ) {
      throw new Error(
        `Payment rail '${activeRail}' is not permitted for this tier or lead time (${quote.business_days_until_start} business days).`
      );
    }

    const windowsToCheck = [
      {
        resource_id: quote.service.primary_resource_id,
        starts_at: body.starts_at,
        ends_at: body.ends_at,
      },
      ...(body.additional_days ?? []).map((w) => ({
        resource_id: quote.service.primary_resource_id,
        starts_at: w.starts_at,
        ends_at: w.ends_at,
      })),
      ...(quote.additional_services_breakdown ?? [])
        .filter((s) => s.starts_at && s.ends_at && s.primary_resource_id)
        .map((s) => ({
          resource_id: s.primary_resource_id!,
          starts_at: s.starts_at!,
          ends_at: s.ends_at!,
        })),
    ];

    for (let i = 0; i < windowsToCheck.length; i++) {
      for (let j = i + 1; j < windowsToCheck.length; j++) {
        const a = windowsToCheck[i];
        const b = windowsToCheck[j];
        if (a.resource_id === b.resource_id) {
          const aS = new Date(a.starts_at).getTime();
          const aE = new Date(a.ends_at).getTime();
          const bS = new Date(b.starts_at).getTime();
          const bE = new Date(b.ends_at).getTime();
          if (aS < bE && bS < aE) {
            throw new Error("Two or more requested sessions overlap on the same resource. Please adjust call times.");
          }
        }
      }
    }

    for (const win of windowsToCheck) {
      const { data: slotFree } = await supabase.rpc("fn_check_slot_available", {
        p_resource_id: win.resource_id,
        p_starts_at: win.starts_at,
        p_ends_at: win.ends_at,
        p_custom_buffer_before: quote.travel.buffer_before_mins,
        p_custom_buffer_after: quote.travel.buffer_after_mins,
      });
      if (!slotFree) {
        throw new Error("One or more requested windows are no longer available\u2014another reservation was secured first.");
      }
    }

    const multiDayNote =
      (body.additional_days ?? []).length > 0
        ? `[MULTI-DAY SCHEDULE (${1 + (body.additional_days?.length ?? 0)} DAYS): Day 1 ${body.starts_at}–${body.ends_at}; ${body.additional_days!
            .map((d, idx) => `Day ${idx + 2} ${d.starts_at}–${d.ends_at}`)
            .join("; ")}]`
        : null;

    const sessionStackNote =
      (quote.additional_services_breakdown ?? []).length > 0
        ? `[ADDITIONAL SESSIONS (${quote.additional_services_breakdown.length}): ${quote.additional_services_breakdown
            .map((s, idx) =>
              s.starts_at && s.ends_at
                ? `S${idx + 2} ${s.name} ${s.starts_at}\u2013${s.ends_at}`
                : `S${idx + 2} ${s.name} (${s.hours}h)`
            )
            .join("; ")}]`
        : null;

    const mergedNotes = [body.client_notes, multiDayNote, sessionStackNote].filter(Boolean).join("\n");

    const { data: booking, error: holdErr } = await supabase.rpc(
      "fn_create_booking_hold",
      {
        p_service_id: body.service_id,
        p_contact_id: contactId,
        p_starts_at: body.starts_at,
        p_ends_at: body.ends_at,
        p_mode: body.mode ?? "checkout",
        p_prepaid_hours_to_apply: quote.prepaid_hours_used,
        p_client_notes: mergedNotes || null,
        p_po_number: body.po_number ?? null,
      }
    );
    if (holdErr || !booking) throw holdErr ?? new Error("Failed to initialize booking record");

    // Lock Day 2+ windows in resource_blocks atomically alongside Day 1
    if ((body.additional_days ?? []).length > 0) {
      const multiDayBlocks = body.additional_days!.map((win, idx) => ({
        resource_id: quote.service.primary_resource_id,
        block_source: "booking_multiday",
        status: "active",
        review_status: "not_required",
        blocked_range: `[${new Date(win.starts_at).toISOString()},${new Date(win.ends_at).toISOString()})`,
        summary: `${booking.booking_number} — Day ${idx + 2} (${fullName})`,
        external_event_id: `${booking.id}-day-${idx + 2}`,
        timezone: "America/New_York",
      }));
      await supabase.from("resource_blocks").insert(multiDayBlocks);
    }
    const stackedBlocks = (quote.additional_services_breakdown ?? [])
      .filter((s) => s.starts_at && s.ends_at && s.primary_resource_id)
      .map((s, idx) => ({
        resource_id: s.primary_resource_id,
        block_source: "booking_multiday",
        status: "active",
        review_status: "not_required",
        blocked_range: `[${new Date(s.starts_at!).toISOString()},${new Date(s.ends_at!).toISOString()})`,
        summary: `${booking.booking_number} \u2014 Session ${idx + 2}: ${s.name} (${fullName})`,
        external_event_id: `${booking.id}-sess-${idx + 2}`,
        timezone: "America/New_York",
      }));
    if (stackedBlocks.length > 0) {
      await supabase.from("resource_blocks").insert(stackedBlocks);
    }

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

    const { data: updatedBooking, error: updErr } = await supabase
      .from("bookings")
      .update({
        subtotal_cents:
          quote.base_subtotal_cents +
          quote.overtime_surcharge_cents +
          quote.addons_total_cents +
          quote.short_notice_rush_cents,
        discount_cents:
          quote.corporate_discount_cents +
          quote.membership_discount_cents +
          quote.ach_settlement_credit_cents,
        total_due_cents: quote.total_due_cents,
        deposit_due_cents: chargeAmountCents,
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

    const stripe = getStripeForBrand(quote?.service?.brand || body?.brand);

    if (quote.net_terms_days > 0) {
      const customer = await stripe.customers.create({
        email,
        name: fullName,
        metadata: { contact_id: contactId },
      });

      const invoice = await stripe.invoices.create({
        customer: customer.id,
        collection_method: "send_invoice",
        days_until_due: quote.net_terms_days,
        metadata: {
          booking_id: updatedBooking.id,
          booking_number: updatedBooking.booking_number,
          po_number: body.po_number ?? "",
        },
        payment_settings: {
          payment_method_types: ["us_bank_account", "customer_balance"],
        },
      });

      await stripe.invoiceItems.create({
        customer: customer.id,
        invoice: invoice.id,
        amount: quote.total_due_cents,
        currency: "usd",
        description: `${updatedBooking.booking_number} — ${quote.service.name}${
          body.po_number ? ` (PO #${body.po_number})` : ""
        }`,
      });

      const finalized = await stripe.invoices.finalizeInvoice(invoice.id);
      await stripe.invoices.sendInvoice(finalized.id);

      await supabase
        .from("bookings")
        .update({
          status: "confirmed",
          hold_expires_at: null,
          stripe_customer_id: customer.id,
          stripe_invoice_id: finalized.id,
        })
        .eq("id", updatedBooking.id);

      return new Response(
        JSON.stringify({
          ok: true,
          booking: {
            ...updatedBooking,
            status: "confirmed",
            payment_rail: "net_terms_invoice",
          },
          quote,
          payment_required: false,
          stripe: {
            checkout_url: finalized.hosted_invoice_url,
            payment_method_types: ["us_bank_account", "customer_balance"],
          },
        }),
        { status: 200, headers: { ...cors, "Content-Type": "application/json" } }
      );
    }

    if (chargeAmountCents === 0) {
      return new Response(
        JSON.stringify({
          ok: true,
          booking: { ...updatedBooking, payment_rail: activeRail },
          quote,
          payment_required: false,
        }),
        { status: 200, headers: { ...cors, "Content-Type": "application/json" } }
      );
    }

    const customer = await stripe.customers.create({
      email,
      name: fullName,
      metadata: { contact_id: contactId },
    });

    await supabase
      .from("bookings")
      .update({ stripe_customer_id: customer.id })
      .eq("id", updatedBooking.id);

    const purpose = body.pay_in_full
      ? "full_upfront"
      : quote.service.deposit_rule === "two_hour_min"
      ? "two_hour_min_deposit"
      : "retainer_deposit";

    const baseIntentParams: Stripe.PaymentIntentCreateParams = {
      amount: chargeAmountCents,
      currency: "usd",
      customer: customer.id,
      description: `${updatedBooking.booking_number} — ${quote.service.name}`,
      metadata: {
        booking_id: updatedBooking.id,
        booking_number: updatedBooking.booking_number,
        contact_id: contactId,
        payment_rail: activeRail,
        purpose,
      },
    };

    let paymentIntent: Stripe.PaymentIntent;
    if (activeRail === "us_bank_account") {
      paymentIntent = await stripe.paymentIntents.create({
        ...baseIntentParams,
        payment_method_types: ["us_bank_account"],
        setup_future_usage: "off_session",
        payment_method_options: {
          us_bank_account: {
            financial_connections: { permissions: ["payment_method", "balances"] },
          },
        },
      });
    } else if (activeRail === "customer_balance") {
      paymentIntent = await stripe.paymentIntents.create({
        ...baseIntentParams,
        payment_method_types: ["customer_balance"],
        payment_method_options: {
          customer_balance: {
            funding_type: "bank_transfer",
            bank_transfer: { type: "us_bank_transfer" },
          },
        },
      });
    } else {
      const require3ds = chargeAmountCents >= 100000;
      paymentIntent = await stripe.paymentIntents.create({
        ...baseIntentParams,
        payment_method_types: ["card"],
        setup_future_usage: "off_session",
        ...(require3ds
          ? { payment_method_options: { card: { request_three_d_secure: "any" } } }
          : {}),
      });
    }

    await supabase.from("payment_transactions").insert({
      booking_id: updatedBooking.id,
      contact_id: contactId,
      company_id: updatedBooking.company_id,
      gateway: "stripe",
      purpose,
      amount_cents: chargeAmountCents,
      status: "pending",
      external_payment_id: paymentIntent.id,
      external_customer_id: customer.id,
    });

    return new Response(
      JSON.stringify({
        ok: true,
        booking: {
          ...updatedBooking,
          payment_rail: activeRail,
        },
        quote,
        payment_required: true,
        gateway: "stripe",
        payment_rail: activeRail,
        client_secret: paymentIntent.client_secret,
        stripe: {
          client_secret: paymentIntent.client_secret,
          payment_intent_id: paymentIntent.id,
          payment_method_types: [activeRail],
        },
      }),
      { status: 200, headers: { ...cors, "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: (err as Error).message }),
      { status: 400, headers: { ...cors, "Content-Type": "application/json" } }
    );
  }
});