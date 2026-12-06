import { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const STUDIO_ORIGIN = "2530 Spring Grove Ave, Cincinnati, OH 45214";
const IRS_MILEAGE_CENTS = 76; // $0.76/mile round-trip beyond 25-mile local core

export type PaymentRail =
  | "card"
  | "us_bank_account"
  | "customer_balance"
  | "vip_hold"
  | "prepaid_hours";

export interface QuoteInput {
  service_id: string;
  starts_at: string;
  ends_at: string;
  location_mode: "in_studio" | "on_location";
  location_address?: string;
  location_is_outdoor?: boolean;
  addons?: Array<{ addon_id: string; quantity: number }>;
  contact_id?: string;
  prepaid_hours_to_apply?: number;
  selected_rail?: PaymentRail;
  mode?: "checkout" | "vip_hold";
}

export interface CalculatedQuote {
  service: Record<string, unknown>;
  hours: number;
  business_days_until_start: number;
  hourly_rate_cents: number;
  base_subtotal_cents: number;
  addons_breakdown: Array<{
    addon_id: string | null;
    name: string;
    quantity: number;
    unit_price_cents: number;
    total_price_cents: number;
    is_comped_perk?: boolean;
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
  ach_settlement_credit_cents: number;
  ach_perk_label: string | null;
  prepaid_hours_used: number;
  prepaid_credit_cents: number;
  total_due_cents: number;
  deposit_due_cents: number;
  balance_due_cents: number;
  payment_routing: {
    tier: 1 | 2 | 3;
    ach_eligible_by_lead_time: boolean;
    allowed_rails: PaymentRail[];
    recommended_rail: PaymentRail;
  };
}

function countBusinessDaysUntil(targetDate: Date): number {
  const cursor = new Date();
  cursor.setHours(0, 0, 0, 0);
  const end = new Date(targetDate);
  end.setHours(0, 0, 0, 0);

  if (end <= cursor) return 0;

  let businessDays = 0;
  while (cursor < end) {
    cursor.setDate(cursor.getDate() + 1);
    const day = cursor.getDay();
    if (day !== 0 && day !== 6) businessDays++;
  }
  return businessDays;
}

function getEasternMinutesOfDay(date: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(date);

  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

async function computeGoogleRoute(destination: string): Promise<{
  miles: number;
  minutes: number;
}> {
  const apiKey = Deno.env.get("GOOGLE_MAPS_API_KEY");
  if (!apiKey) throw new Error("Missing GOOGLE_MAPS_API_KEY secret");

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
    throw new Error(`Google Routes API error: ${await res.text()}`);
  }

  const data = await res.json();
  const route = data.routes?.[0];
  if (!route) {
    throw new Error("Unable to calculate driving route to the provided location address");
  }

  const miles = Number(((route.distanceMeters ?? 0) / 1609.344).toFixed(2));
  const seconds = parseInt(String(route.duration ?? "0s").replace("s", ""), 10) || 0;
  return { miles, minutes: Math.ceil(seconds / 60) };
}

export async function calculateBookingQuote(
  supabase: SupabaseClient,
  input: QuoteInput
): Promise<CalculatedQuote> {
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
  const businessDaysUntilStart = countBusinessDaysUntil(start);

  if (hours <= 0 || hours * 60 < service.min_duration_mins) {
    throw new Error(`Minimum booking duration is ${service.min_duration_mins} minutes`);
  }

  // 2. Resolve hourly tier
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

  // 3. Calculate paid add-ons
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
        unitPrice = Math.max(addon.price_cents, pctAmount);
      } else if (pctAmount > 0) {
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

  // 4. Contractual Deviations Rule: +40% Rush Fee if booked within 5 days (120 hours)
  const hoursUntilStart = (start.getTime() - Date.now()) / 3_600_000;
  const shortNoticeRushCents =
    service.brand === "nmc" && hoursUntilStart > 0 && hoursUntilStart <= 120
      ? Math.round((baseSubtotalCents + addonsTotalCents) * 0.40)
      : 0;

  // 5. Calibrated 5-Zone Travel Logistics & Buffer Expansion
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

    const startMinsOfDay = getEasternMinutesOfDay(start);
    const endMinsOfDay = getEasternMinutesOfDay(end);
    // Contractual Zone 2 hotel rule: call < 7:30 AM (450m) or wrap > 8:30 PM (1230m)
    const earlyOrLate = startMinsOfDay < 450 || endMinsOfDay > 1230;

    if (miles <= 25) {
      // Zone 0 (0-25 mi): 30m before / 30m after
      travel = {
        zone: 0,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 0,
        buffer_before_mins: Math.max(baseBufBefore, 30),
        buffer_after_mins: Math.max(baseBufAfter, 30),
        requires_overnight_hotel: false,
        requires_custom_approval: false,
      };
    } else if (miles <= 60) {
      // Zone 1 (26-60 mi): 60m before / 60m after
      travel = {
        zone: 1,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 25000 + mileageCents,
        buffer_before_mins: Math.max(baseBufBefore, 60),
        buffer_after_mins: Math.max(baseBufAfter, 60),
        requires_overnight_hotel: false,
        requires_custom_approval: false,
      };
    } else if (miles <= 120) {
      // Zone 2 (61-120 mi): 120m before / 120m after
      travel = {
        zone: 2,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 50000 + mileageCents,
        buffer_before_mins: Math.max(baseBufBefore, 120),
        buffer_after_mins: Math.max(baseBufAfter, 120),
        requires_overnight_hotel: earlyOrLate,
        requires_custom_approval: earlyOrLate,
      };
    } else if (miles <= 300) {
      // Zone 3 (121-300 mi): 180m/180m (121-180 mi) or Full-Day + next-morning until 12:00 PM (181-300 mi)
      const isDeepZone3 = miles > 180;
      const beforeMins = isDeepZone3 ? Math.max(180, startMinsOfDay) : 180;
      const afterMins = isDeepZone3
        ? Math.max(180, (24 * 60 - endMinsOfDay) + 12 * 60)
        : 180;

      travel = {
        zone: 3,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 75000 + mileageCents,
        buffer_before_mins: beforeMins,
        buffer_after_mins: afterMins,
        requires_overnight_hotel: true,
        requires_custom_approval: true,
      };
    } else {
      // Zone 4 (300+ mi Air Travel): T-1 Inbound Day + Full Shoot Day + T+1 Outbound Day (if wrap > 2:00 PM / 840m)
      const beforeMins = startMinsOfDay + 24 * 60;
      const afterMins = endMinsOfDay > 840
        ? (24 * 60 - endMinsOfDay) + 24 * 60
        : (24 * 60 - endMinsOfDay) + 14 * 60;

      travel = {
        zone: 4,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 145000,
        buffer_before_mins: beforeMins,
        buffer_after_mins: afterMins,
        requires_overnight_hotel: true,
        requires_custom_approval: true,
      };
    }
  }

  const grossSubtotalCents =
    baseSubtotalCents + addonsTotalCents + shortNoticeRushCents + travel.fee_cents;

  // 6. Corporate Discount & Prepaid Member Hours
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

  const preIncentiveTotalCents = Math.max(
    0,
    grossSubtotalCents - corporateDiscountCents - prepaidCreditCents
  );

  // 7. Compute Preliminary Deposit to Determine High-Pass Routing Tier
  let preliminaryDepositCents = 0;
  if (
    input.mode === "vip_hold" ||
    preIncentiveTotalCents === 0 ||
    waiveDeposit ||
    netTermsDays > 0
  ) {
    preliminaryDepositCents = 0;
  } else if (service.deposit_rule === "two_hour_min") {
    preliminaryDepositCents = Math.min(preIncentiveTotalCents, hourlyRateCents * 2);
  } else if (service.deposit_rule === "percent_retainer") {
    preliminaryDepositCents = Math.round(
      preIncentiveTotalCents * (Number(service.deposit_percent) / 100)
    );
  } else {
    preliminaryDepositCents = preIncentiveTotalCents;
  }

  // 8. 3-Tier High-Pass Routing Matrix + 7-Business-Day ACH Clearance Gate
  const achEligibleByLeadTime = businessDaysUntilStart >= 7;
  let tier: 1 | 2 | 3 = 1;
  let allowedRails: PaymentRail[] = [];
  let recommendedRail: PaymentRail = "card";

  if (preliminaryDepositCents === 0) {
    allowedRails = [input.mode === "vip_hold" ? "vip_hold" : "prepaid_hours"];
    recommendedRail = allowedRails[0];
  } else if (preliminaryDepositCents < 100000) {
    tier = 1;
    allowedRails = achEligibleByLeadTime ? ["card", "us_bank_account"] : ["card"];
    recommendedRail = "card";
  } else if (preliminaryDepositCents < 500000) {
    tier = 2;
    allowedRails = achEligibleByLeadTime ? ["us_bank_account", "card"] : ["card"];
    recommendedRail = achEligibleByLeadTime ? "us_bank_account" : "card";
  } else {
    tier = 3;
    allowedRails = achEligibleByLeadTime
      ? ["us_bank_account", "customer_balance"]
      : ["customer_balance"];
    recommendedRail = achEligibleByLeadTime ? "us_bank_account" : "customer_balance";
  }

  // 9. Calibrated ACH Settlement Credit ($100 at $5,000-$7,499; $150 at $7,500+)
  let achPerkLabel: string | null = null;
  let achSettlementCreditCents = 0;

  if (preliminaryDepositCents >= 750000) {
    achPerkLabel = "Direct Bank Settlement Credit (-$150.00)";
    if (input.selected_rail === "us_bank_account") {
      achSettlementCreditCents = 15000;
    }
  } else if (preliminaryDepositCents >= 500000) {
    achPerkLabel = "Direct Bank Settlement Credit (-$100.00)";
    if (input.selected_rail === "us_bank_account") {
      achSettlementCreditCents = 10000;
    }
  } else if (
    service.brand === "nmc" &&
    service.quadrant === "AB" &&
    baseSubtotalCents >= 260000
  ) {
    achPerkLabel = "Complimentary Priority 48-Hour Expedited First-Look Gallery ($780+ Value)";
  } else if (service.brand === "nmc" && baseSubtotalCents >= 160000) {
    achPerkLabel = "Complimentary 300 DPI High-Definition Master Print Files ($350 Value)";
  } else if (service.brand === "nfinity" && hours >= 8) {
    achPerkLabel = "Complimentary Studio Lighting Tier Upgrade ($120 Value)";
  }

  if (
    input.selected_rail === "us_bank_account" &&
    achPerkLabel &&
    achSettlementCreditCents === 0
  ) {
    addonsBreakdown.push({
      addon_id: null,
      name: `ACH Incentive: ${achPerkLabel}`,
      quantity: 1,
      unit_price_cents: 0,
      total_price_cents: 0,
      is_comped_perk: true,
    });
  }

  const totalDueCents = Math.max(0, preIncentiveTotalCents - achSettlementCreditCents);
  const depositDueCents = Math.max(0, preliminaryDepositCents - achSettlementCreditCents);

  return {
    service,
    hours,
    business_days_until_start: businessDaysUntilStart,
    hourly_rate_cents: hourlyRateCents,
    base_subtotal_cents: baseSubtotalCents,
    addons_breakdown: addonsBreakdown,
    addons_total_cents: addonsTotalCents,
    short_notice_rush_cents: shortNoticeRushCents,
    travel,
    corporate_discount_cents: corporateDiscountCents,
    ach_settlement_credit_cents: achSettlementCreditCents,
    ach_perk_label: achPerkLabel,
    prepaid_hours_used: prepaidHoursUsed,
    prepaid_credit_cents: prepaidCreditCents,
    total_due_cents: totalDueCents,
    deposit_due_cents: depositDueCents,
    balance_due_cents: Math.max(0, totalDueCents - depositDueCents),
    payment_routing: {
      tier,
      ach_eligible_by_lead_time: achEligibleByLeadTime,
      allowed_rails: allowedRails,
      recommended_rail: recommendedRail,
    },
  };
}