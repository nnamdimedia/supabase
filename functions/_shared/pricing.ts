import { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const STUDIO_ORIGIN = "2530 Spring Grove Ave, Cincinnati, OH 45214";
const IRS_MILEAGE_CENTS = 76; // $0.76/mile round-trip beyond 25-mile local core

export interface QuoteInput {
  service_id: string;
  starts_at: string; // ISO 8601 timestamptz
  ends_at: string;   // ISO 8601 timestamptz
  location_mode: "in_studio" | "on_location";
  location_address?: string;
  location_is_outdoor?: boolean;
  addons?: Array<{ addon_id: string; quantity: number }>;
  contact_id?: string;
  prepaid_hours_to_apply?: number;
  mode?: "checkout" | "vip_hold";
}

export interface CalculatedQuote {
  service: Record<string, unknown>;
  hours: number;
  hourly_rate_cents: number;
  base_subtotal_cents: number;
  addons_breakdown: Array<{
    addon_id: string;
    name: string;
    quantity: number;
    unit_price_cents: number;
    total_price_cents: number;
  }>;
  addons_total_cents: number;
  short_notice_rush_cents: number;
  travel: {
    zone: number;
    distance_miles: number;
    duration_mins: number;
    fee_cents: number;
    buffer_before_mins: number;
    buffer_after_mins: number;
    requires_overnight_hotel: boolean;
    requires_custom_approval: boolean;
  };
  corporate_discount_cents: number;
  prepaid_hours_used: number;
  prepaid_credit_cents: number;
  total_due_cents: number;
  deposit_due_cents: number;
  balance_due_cents: number;
}

async function computeGoogleRoute(destination: string): Promise<{
  miles: number;
  minutes: number;
}> {
  const apiKey = Deno.env.get("GOOGLE_MAPS_API_KEY");
  if (!apiKey) {
    throw new Error("Missing GOOGLE_MAPS_API_KEY secret");
  }

  const res = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": "routes.distanceMeters,routes.duration",
    },
    body: JSON.stringify({
      origin: { address: STUDIO_ORIGIN },
      destination: { address: destination },
      travelMode: "DRIVE",
      routingPreference: "TRAFFIC_AWARE",
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Routes API error: ${errText}`);
  }

  const data = await res.json();
  const route = data.routes?.[0];
  if (!route) {
    throw new Error("Unable to calculate driving route to the provided location address");
  }

  const miles = Number(((route.distanceMeters ?? 0) / 1609.344).toFixed(2));
  const seconds = parseInt(String(route.duration ?? "0s").replace("s", ""), 10) || 0;
  const minutes = Math.ceil(seconds / 60);

  return { miles, minutes };
}

export async function calculateBookingQuote(
  supabase: SupabaseClient,
  input: QuoteInput
): Promise<CalculatedQuote> {
  // 1. Fetch service & resource
  const { data: service, error: svcErr } = await supabase
    .from("services")
    .select("*, resources(*)")
    .eq("id", input.service_id)
    .eq("is_active", true)
    .single();

  if (svcErr || !service) throw new Error("Service not found or inactive");

  const start = new Date(input.starts_at);
  const end = new Date(input.ends_at);
  const hours = (end.getTime() - start.getTime()) / 3_600_000;

  if (hours <= 0 || hours * 60 < service.min_duration_mins) {
    throw new Error(`Minimum booking duration is ${service.min_duration_mins} minutes`);
  }

  // 2. Resolve hourly tier (FD Photo Studio-style bulk discounts)
  const { data: tiers } = await supabase
    .from("pricing_tiers")
    .select("*")
    .eq("service_id", service.id)
    .lte("min_hours", hours)
    .order("min_hours", { ascending: false });

  const matchedTier = (tiers ?? []).find(
    (t) => t.max_hours === null || hours <= Number(t.max_hours)
  );
  const hourlyRateCents = matchedTier ? matchedTier.hourly_rate_cents : service.base_rate_cents;
  const baseSubtotalCents = service.is_hourly
    ? Math.round(hourlyRateCents * hours)
    : service.base_rate_cents;

  // 3. Calculate add-ons (supports flat, per-hour, percentage, and floor+percentage rules)
  const addonsBreakdown: CalculatedQuote["addons_breakdown"] = [];
  let addonsTotalCents = 0;

  if (input.addons && input.addons.length > 0) {
    const addonIds = input.addons.map((a) => a.addon_id);
    const { data: dbAddons } = await supabase
      .from("addons")
      .select("*")
      .in("id", addonIds)
      .eq("is_active", true);

    const addonMap = new Map((dbAddons ?? []).map((a) => [a.id, a]));

    for (const item of input.addons) {
      const addon = addonMap.get(item.addon_id);
      if (!addon || item.quantity < 1) continue;

      let unitPrice = addon.price_cents;
      const pctAmount =
        Number(addon.percent_of_base) > 0
          ? Math.round(baseSubtotalCents * (Number(addon.percent_of_base) / 100))
          : 0;

      if (addon.price_cents > 0 && pctAmount > 0) {
        // e.g., Culled Proof Archive: GREATEST($500, 100% of base package)
        unitPrice = Math.max(addon.price_cents, pctAmount);
      } else if (pctAmount > 0) {
        // e.g., Rush Delivery (+30% or +50% of base package)
        unitPrice = pctAmount;
      } else if (addon.per_hour) {
        unitPrice = Math.round(addon.price_cents * hours);
      }

      const lineTotal = unitPrice * item.quantity;
      addonsTotalCents += lineTotal;
      addonsBreakdown.push({
        addon_id: addon.id,
        name: addon.name,
        quantity: item.quantity,
        unit_price_cents: unitPrice,
        total_price_cents: lineTotal,
      });
    }
  }

  // 4. Contractual Deviations Rule: +40% Rush Fee if awarded within 5 days (120 hours)
  const hoursUntilStart = (start.getTime() - Date.now()) / 3_600_000;
  const shortNoticeRushCents =
    service.brand === "nmc" && hoursUntilStart > 0 && hoursUntilStart <= 120
      ? Math.round((baseSubtotalCents + addonsTotalCents) * 0.40)
      : 0;

  // 5. 5-Zone Travel Logistics & Opportunity-Cost Buffer Expansion
  const baseBufBefore = service.resources?.default_buffer_before_mins ?? 0;
  const baseBufAfter = service.resources?.default_buffer_after_mins ?? 30;

  let travel = {
    zone: 0,
    distance_miles: 0,
    duration_mins: 0,
    fee_cents: 0,
    buffer_before_mins: baseBufBefore,
    buffer_after_mins: baseBufAfter,
    requires_overnight_hotel: false,
    requires_custom_approval: false,
  };

  if (input.location_mode === "on_location") {
    if (!input.location_address?.trim()) {
      throw new Error("A street address is required for on-location bookings");
    }

    const { miles, minutes } = await computeGoogleRoute(input.location_address);
    const extraRtMiles = Math.max(0, (miles - 25) * 2);
    const mileageCents = Math.round(extraRtMiles * IRS_MILEAGE_CENTS);

    // Check early call (< 7:30 AM) or late wrap (> 8:30 PM) in Cincinnati local time
    const localHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        hour: "numeric",
        hour12: false,
      }).format(start)
    );
    const endLocalHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        hour: "numeric",
        hour12: false,
      }).format(end)
    );
    const earlyOrLate = localHour < 7 || endLocalHour >= 21;

    if (miles <= 25) {
      travel = {
        zone: 0,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 0,
        buffer_before_mins: baseBufBefore + minutes + 15,
        buffer_after_mins: baseBufAfter + minutes + 15,
        requires_overnight_hotel: false,
        requires_custom_approval: false,
      };
    } else if (miles <= 60) {
      travel = {
        zone: 1,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 25000 + mileageCents, // $250 Half-Day + mileage
        buffer_before_mins: baseBufBefore + minutes + 30,
        buffer_after_mins: baseBufAfter + minutes + 30,
        requires_overnight_hotel: false,
        requires_custom_approval: false,
      };
    } else if (miles <= 120) {
      travel = {
        zone: 2,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 50000 + mileageCents, // $500 Full-Day + mileage
        buffer_before_mins: baseBufBefore + minutes + 30,
        buffer_after_mins: baseBufAfter + minutes + 30,
        requires_overnight_hotel: earlyOrLate,
        requires_custom_approval: earlyOrLate,
      };
    } else if (miles <= 300) {
      travel = {
        zone: 3,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 75000 + mileageCents, // $750 Overland + mileage (hotel/per diem billed separately)
        buffer_before_mins: baseBufBefore + minutes + 45,
        buffer_after_mins: baseBufAfter + minutes + 45,
        requires_overnight_hotel: true,
        requires_custom_approval: true,
      };
    } else {
      // Zone 4 (300+ mi — NYC, LA, Miami): Gated Quadrant AB Flat Logistics Buyout
      travel = {
        zone: 4,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 145000, // $1,450 base buyout
        buffer_before_mins: baseBufBefore + 240,
        buffer_after_mins: baseBufAfter + 240,
        requires_overnight_hotel: true,
        requires_custom_approval: true,
      };
    }
  }

  const grossSubtotalCents =
    baseSubtotalCents + addonsTotalCents + shortNoticeRushCents + travel.fee_cents;

  // 6. Corporate Discount & Prepaid Member Hours (if contact_id provided)
  let corporateDiscountCents = 0;
  let waiveDeposit = false;
  let netTermsDays = 0;
  let prepaidHoursUsed = 0;
  let prepaidCreditCents = 0;

  if (input.contact_id) {
    const { data: contact } = await supabase
      .from("platform_contacts")
      .select("company_id")
      .eq("id", input.contact_id)
      .single();

    if (contact?.company_id) {
      const { data: corp } = await supabase
        .from("corporate_accounts")
        .select("*")
        .eq("company_id", contact.company_id)
        .eq("is_active", true)
        .single();

      if (corp) {
        if (Number(corp.custom_discount_pct) > 0) {
          corporateDiscountCents = Math.round(
            grossSubtotalCents * (Number(corp.custom_discount_pct) / 100)
          );
        }
        waiveDeposit = corp.waive_deposit;
        netTermsDays = corp.net_terms_days;
      }
    }

    if ((input.prepaid_hours_to_apply ?? 0) > 0) {
      const { data: wallet } = await supabase
        .from("member_wallets")
        .select("*")
        .or(`contact_id.eq.${input.contact_id},company_id.eq.${contact?.company_id ?? "00000000-0000-0000-0000-000000000000"}`)
        .limit(1)
        .single();

      if (!wallet || Number(wallet.available_hours) < input.prepaid_hours_to_apply!) {
        throw new Error("Insufficient prepaid member hours available");
      }

      prepaidHoursUsed = Math.min(input.prepaid_hours_to_apply!, hours);
      prepaidCreditCents = Math.round(prepaidHoursUsed * hourlyRateCents);
    }
  }

  const totalDueCents = Math.max(
    0,
    grossSubtotalCents - corporateDiscountCents - prepaidCreditCents
  );

  // 7. Upfront Deposit Policy (50% NMC Retainer | 2-Hr Min Nfinity | $0 VIP Hold/Net Terms)
  let depositDueCents = 0;
  if (
    input.mode === "vip_hold" ||
    totalDueCents === 0 ||
    waiveDeposit ||
    netTermsDays > 0
  ) {
    depositDueCents = 0;
  } else if (service.deposit_rule === "two_hour_min") {
    depositDueCents = Math.min(totalDueCents, hourlyRateCents * 2);
  } else if (service.deposit_rule === "percent_retainer") {
    depositDueCents = Math.round(totalDueCents * (Number(service.deposit_percent) / 100));
  } else {
    depositDueCents = totalDueCents;
  }

  return {
    service,
    hours,
    hourly_rate_cents: hourlyRateCents,
    base_subtotal_cents: baseSubtotalCents,
    addons_breakdown: addonsBreakdown,
    addons_total_cents: addonsTotalCents,
    short_notice_rush_cents: shortNoticeRushCents,
    travel,
    corporate_discount_cents: corporateDiscountCents,
    prepaid_hours_used: prepaidHoursUsed,
    prepaid_credit_cents: prepaidCreditCents,
    total_due_cents: totalDueCents,
    deposit_due_cents: depositDueCents,
    balance_due_cents: Math.max(0, totalDueCents - depositDueCents),
  };
}
