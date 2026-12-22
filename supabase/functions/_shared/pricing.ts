/**
 * @purpose Authoritative pricing, 24-hour tiered overtime, 5-zone road telemetry, comped amenity overrides, and ACH-first payment routing engine for AuraStage.
 * @invariants Enforces 08:00-20:00 1.0x Standard, 20:00-24:00 1.5x Extended (3h min hourly if touching 22:00-24:00), 00:00-08:00 2.0x Concierge [Overnight] Hours (4h min hourly); flat-rate sessions keep catalog duration while receiving multipliers; STUDIO_ORIGIN locked to 2541 Cook St.
 * @touches services, pricing_tiers, addons, member_wallets, corporate_accounts, Google Routes API
 */
import { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

// Client entry & Google Maps pin: 2541 Cook St, Suite #2G, Cincinnati, OH 45214
// Legal / COI certificate-holder: 2530 Spring Grove Ave, Suite #2G, Cincinnati, OH 45214
const STUDIO_ORIGIN = "2541 Cook St, Cincinnati, OH 45214";
const IRS_MILEAGE_CENTS = 76;

// Origin: exact 2541 Cook Street entrance pin (matches mapLinks.ts)
const STUDIO_ORIGIN_COORDS = { latitude: 39.128732, longitude: -84.5359483 };

export type PaymentRail =
  | "card"
  | "us_bank_account"
  | "customer_balance"
  | "vip_hold"
  | "prepaid_hours"
  | "net_terms_invoice";

export interface AdditionalDayInput {
  starts_at: string;
  ends_at: string;
}

export interface QuoteInput {
  service_id: string;
  additional_services?: Array<{ service_id: string; hours?: number; quantity?: number; starts_at?: string; ends_at?: string }>;
  additional_days?: AdditionalDayInput[];
  starts_at: string;
  ends_at: string;
  location_mode: "in_studio" | "on_location";
  location_address?: string;
  location_is_outdoor?: boolean;
  addons?: Array<{ addon_id: string; quantity: number }>;
  addon_ids?: string[];
  contact_id?: string;
  company_id?: string;
  prepaid_hours_to_apply?: number;
  selected_rail?: PaymentRail;
  mode?: "checkout" | "vip_hold";
}

export interface QuoteOptions {
  // Strictly populated server-side ONLY after verifying is_aura_staff() — never pass raw client body
  staffCompedAddonIds?: string[];
}

export interface CalculatedQuote {
  service: Record<string, unknown>;
  additional_services_breakdown: Array<{
    service_id: string;
    name: string;
    hours: number;
    unit_rate_cents: number;
    total_cents: number;
    starts_at?: string;
    ends_at?: string;
    primary_resource_id?: string;
    overtime_cents?: number;
  }>;
  total_days: number;
  additional_days_breakdown: Array<{
    starts_at: string;
    ends_at: string;
    hours: number;
    subtotal_cents: number;
  }>;
  hours: number;
  business_days_until_start: number;
  hourly_rate_cents: number;
  base_subtotal_cents: number;
  overtime_surcharge_cents: number;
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
  membership_discount_cents: number;
  ach_settlement_credit_cents: number;
  ach_perk_label: string | null;
  prepaid_hours_used: number;
  prepaid_credit_cents: number;
  net_terms_days: number;
  total_due_cents: number;
  deposit_due_cents: number;
  balance_due_cents: number;
  payment_routing: {
    tier: 1 | 2 | 3;
    ach_eligible_by_lead_time: boolean;
    allowed_rails: PaymentRail[];
    recommended_rail: PaymentRail;
    requires_3ds: boolean;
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

// Evaluates 30-minute increments:
// 08:00-20:00 = 1.0x Standard
// 20:00-24:00 = 1.5x Extended Hours (+50%, 3h min hourly if touching 22:00-24:00)
// 00:00-08:00 = 2.0x Concierge [Overnight] Hours (+100%, 4h min hourly)
function evaluateWindowOvertime(
  start: Date,
  end: Date,
  hourlyRateCents: number,
  isHourly: boolean
): { surchargeCents: number; touchesConcierge: boolean; touchesLateExtended: boolean } {
  const stepMs = 30 * 60_000;
  let extraMultiplierHalfHours = 0;
  let touchesConcierge = false;
  let touchesLateExtended = false;

  for (let t = start.getTime(); t < end.getTime(); t += stepMs) {
    const mins = getEasternMinutesOfDay(new Date(t));
    if (mins < 480) {
      // 00:00 - 08:00 -> +1.0x extra (2.0x total)
      extraMultiplierHalfHours += 1.0;
      touchesConcierge = true;
    } else if (mins >= 1200) {
      // 20:00 - 24:00 -> +0.5x extra (1.5x total)
      extraMultiplierHalfHours += 0.5;
      if (mins >= 1320) {
        // 22:00 - 24:00 -> triggers 3-hour minimum on hourly rentals
        touchesLateExtended = true;
      }
    }
  }

  const durationHrs = Math.max(1, (end.getTime() - start.getTime()) / 3_600_000);
  const effectiveRate = isHourly
    ? hourlyRateCents
    : Math.round(hourlyRateCents / durationHrs);

  const surchargeCents = Math.round(extraMultiplierHalfHours * 0.5 * effectiveRate);
  return { surchargeCents, touchesConcierge, touchesLateExtended };
}


async function computeGoogleRoute(
  destination: string
): Promise<{ miles: number; minutes: number }> {
  const apiKey = Deno.env.get("GOOGLE_MAPS_API_KEY");
  if (!apiKey) throw new Error("Missing GOOGLE_MAPS_API_KEY secret");

  const endpoint = "https://routes.googleapis.com/directions/v2:computeRoutes";
  const headers = {
    "Content-Type": "application/json",
    "X-Goog-Api-Key": apiKey,
    "X-Goog-FieldMask": "routes.distanceMeters,routes.duration,routes.description",
  };
  const baseBody = {
    origin: { location: { latLng: STUDIO_ORIGIN_COORDS } },
    destination: { address: destination },
    travelMode: "DRIVE",
    routingPreference: "TRAFFIC_UNAWARE",
    computeAlternativeRoutes: true,
  };

  const [primaryRes, surfaceRes] = await Promise.all([
    fetch(endpoint, { method: "POST", headers, body: JSON.stringify(baseBody) }),
    fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...baseBody, routeModifiers: { avoidHighways: true } }),
    }).catch(() => null),
  ]);

  if (!primaryRes.ok) {
    throw new Error(`Google Routes API error: ${await primaryRes.text()}`);
  }

  const primaryData = await primaryRes.json();
  const candidates: Array<{ distanceMeters?: number; duration?: string }> = [
    ...(primaryData.routes ?? []),
  ];
  if (surfaceRes && surfaceRes.ok) {
    const surfaceData = await surfaceRes.json();
    candidates.push(...(surfaceData.routes ?? []));
  }

  const valid = candidates.filter(
    (r) => typeof r.distanceMeters === "number" && r.distanceMeters! > 0
  );
  if (valid.length === 0) {
    throw new Error("Unable to calculate driving route to the provided location address.");
  }

  const shortest = valid.reduce((best, curr) =>
    curr.distanceMeters! < best.distanceMeters! ? curr : best
  );
  const miles = Number((shortest.distanceMeters! / 1609.344).toFixed(2));
  const seconds = parseInt(String(shortest.duration ?? "0s").replace("s", ""), 10) || 0;
  return { miles, minutes: Math.ceil(seconds / 60) };
}

export async function calculateBookingQuote(
  supabase: SupabaseClient,
  input: QuoteInput,
  options?: QuoteOptions
): Promise<CalculatedQuote> {
  const { data: service, error: svcErr } = await supabase
    .from("services")
    .select("*, resources(*)")
    .eq("id", input.service_id)
    .eq("is_active", true)
    .single();

  if (svcErr || !service) throw new Error("Service not found or inactive");

  const primaryStart = new Date(input.starts_at);
  const primaryEnd = new Date(input.ends_at);
  const primaryHours =
    (primaryEnd.getTime() - primaryStart.getTime()) / 3_600_000;
  const businessDaysUntilStart = countBusinessDaysUntil(primaryStart);

  if (primaryHours <= 0 || primaryHours * 60 < service.min_duration_mins) {
    throw new Error(
      `Minimum reservation duration is ${service.min_duration_mins} minutes.`
    );
  }

  const extraDays = Array.isArray(input.additional_days)
    ? input.additional_days
    : [];
  let totalHours = primaryHours;
  for (const d of extraDays) {
    const dHours =
      (new Date(d.ends_at).getTime() - new Date(d.starts_at).getTime()) /
      3_600_000;
    if (dHours <= 0 || dHours * 60 < service.min_duration_mins) {
      throw new Error(
        `Each reserved day must meet the ${service.min_duration_mins}-minute minimum.`
      );
    }
    totalHours += dHours;
  }

  // 1. Primary & multi-day rate resolution
  const { data: tiers } = await supabase
    .from("pricing_tiers")
    .select("*")
    .eq("service_id", service.id)
    .lte("min_hours", totalHours)
    .order("min_hours", { ascending: false });

  const matchedTier = (tiers ?? []).find(
    (t) => t.max_hours === null || totalHours <= Number(t.max_hours)
  );
  const hourlyRateCents = matchedTier
    ? matchedTier.hourly_rate_cents
    : service.base_rate_cents;

  const primaryOt = evaluateWindowOvertime(
    primaryStart,
    primaryEnd,
    hourlyRateCents,
    Boolean(service.is_hourly)
  );
  if (service.is_hourly && primaryOt.touchesConcierge && primaryHours < 4) {
    throw new Error(
      "Concierge [Overnight] Hours (12:00 AM – 8:00 AM) require a four (4) hour minimum reservation."
    );
  }
  if (service.is_hourly && primaryOt.touchesLateExtended && primaryHours < 3) {
    throw new Error(
      "Extended Hours touching 10:00 PM – 12:00 AM require a three (3) hour minimum reservation."
    );
  }

  let overtimeSurchargeCents = primaryOt.surchargeCents;
  const primaryDaySubtotal = service.is_hourly
    ? Math.round(hourlyRateCents * primaryHours)
    : service.base_rate_cents;

  const additionalDaysBreakdown: CalculatedQuote["additional_days_breakdown"] = [];
  let extraDaysSubtotal = 0;

  for (const d of extraDays) {
    const dStart = new Date(d.starts_at);
    const dEnd = new Date(d.ends_at);
    const dHours = (dEnd.getTime() - dStart.getTime()) / 3_600_000;
    const dayOt = evaluateWindowOvertime(
      dStart,
      dEnd,
      hourlyRateCents,
      Boolean(service.is_hourly)
    );
    if (service.is_hourly && dayOt.touchesConcierge && dHours < 4) {
      throw new Error(
        "Concierge [Overnight] Hours (12:00 AM – 8:00 AM) require a four (4) hour minimum reservation."
      );
    }
    if (service.is_hourly && dayOt.touchesLateExtended && dHours < 3) {
      throw new Error(
        "Extended Hours touching 10:00 PM – 12:00 AM require a three (3) hour minimum reservation."
      );
    }
    overtimeSurchargeCents += dayOt.surchargeCents;

    const dSub = service.is_hourly
      ? Math.round(hourlyRateCents * dHours)
      : service.base_rate_cents;
    extraDaysSubtotal += dSub;
    additionalDaysBreakdown.push({
      starts_at: d.starts_at,
      ends_at: d.ends_at,
      hours: dHours,
      subtotal_cents: dSub,
    });
  }

  const hours = totalHours;
  let baseSubtotalCents = primaryDaySubtotal + extraDaysSubtotal;

  // 2. Additional stacked services (+ Add Service)
  const additionalBreakdown: CalculatedQuote["additional_services_breakdown"] = [];
  if (input.additional_services && input.additional_services.length > 0) {
    const extraIds = input.additional_services.map((s) => s.service_id);
    const { data: extraSvcs } = await supabase
      .from("services")
      .select("*")
      .in("id", extraIds)
      .eq("is_active", true);

    const extraMap = new Map((extraSvcs ?? []).map((s) => [s.id, s]));
    for (const item of input.additional_services) {
      const extra = extraMap.get(item.service_id);
      if (!extra) continue;
      if (extra.brand && service.brand && extra.brand !== service.brand) {
        throw new Error(
          "Cross-brand services must be booked separately under their respective entity."
        );
      }
      const qty = Math.max(1, item.quantity ?? 1);
      let itemHours = item.hours ?? hours;
      let itemOvertimeCents = 0;

      if (item.starts_at && item.ends_at) {
        const eStart = new Date(item.starts_at);
        const eEnd = new Date(item.ends_at);
        const eHours = (eEnd.getTime() - eStart.getTime()) / 3_600_000;
        if (Number.isNaN(eHours) || eHours <= 0 || eHours * 60 < extra.min_duration_mins) {
          throw new Error(
            `${extra.name} requires a minimum duration of ${extra.min_duration_mins} minutes.`
          );
        }
        const eOt = evaluateWindowOvertime(
          eStart,
          eEnd,
          extra.base_rate_cents,
          Boolean(extra.is_hourly)
        );
        if (extra.is_hourly && eOt.touchesConcierge && eHours < 4) {
          throw new Error(
            `${extra.name}: Concierge [Overnight] Hours (12:00 AM \u2013 8:00 AM) require a four (4) hour minimum.`
          );
        }
        if (extra.is_hourly && eOt.touchesLateExtended && eHours < 3) {
          throw new Error(
            `${extra.name}: Late Extended Hours (10:00 PM \u2013 12:00 AM) require a three (3) hour minimum.`
          );
        }
        itemHours = eHours;
        itemOvertimeCents = eOt.surchargeCents * qty;
        overtimeSurchargeCents += itemOvertimeCents;
      }

      const lineTotal = extra.is_hourly
        ? Math.round(extra.base_rate_cents * itemHours * qty)
        : Math.round(extra.base_rate_cents * qty);

      baseSubtotalCents += lineTotal;
      additionalBreakdown.push({
        service_id: extra.id,
        name: extra.name,
        hours: itemHours,
        unit_rate_cents: extra.base_rate_cents,
        total_cents: lineTotal,
        ...(item.starts_at ? { starts_at: item.starts_at } : {}),
        ...(item.ends_at ? { ends_at: item.ends_at } : {}),
        primary_resource_id: extra.primary_resource_id,
        overtime_cents: itemOvertimeCents,
      });
    }
  }

  // 3. Resolve Membership Benefits + Per-Wallet Custom Overrides + Staff Comps
  let memberDiscountPct = 0;
  let compedAddonIds = new Set<string>();
  const staffCompedSet = new Set<string>(options?.staffCompedAddonIds ?? []);
  let allowedResourceIds: string[] = [];
  let walletRecord: Record<string, unknown> | null = null;
  let resolvedCompanyId = input.company_id ?? null;

  if (input.contact_id) {
    const { data: contact } = await supabase
      .from("platform_contacts")
      .select("company_id")
      .eq("id", input.contact_id)
      .maybeSingle();

    if (contact?.company_id) resolvedCompanyId = contact.company_id;

    const { data: wallet } = await supabase
      .from("member_wallets")
      .select("*, membership_tiers(*)")
      .or(
        `contact_id.eq.${input.contact_id},company_id.eq.${
          resolvedCompanyId ?? "00000000-0000-0000-0000-000000000000"
        }`
      )
      .limit(1)
      .maybeSingle();

    if (wallet) {
      walletRecord = wallet;
      const tier = (wallet.membership_tiers as Record<string, unknown> | null) ?? {};
      const overrides = (wallet.custom_overrides as Record<string, unknown> | null) ?? {};

      memberDiscountPct = Number(
        overrides.member_discount_pct ?? tier.member_discount_pct ?? 0
      );
      const mergedComped = [
        ...((tier.comped_addon_ids as string[]) ?? []),
        ...((overrides.comped_addon_ids as string[]) ?? []),
      ];
      compedAddonIds = new Set(mergedComped);
      allowedResourceIds =
        (overrides.allowed_resource_ids as string[]) ??
        (tier.allowed_resource_ids as string[]) ??
        [];

      if (
        allowedResourceIds.length > 0 &&
        !allowedResourceIds.includes(service.primary_resource_id)
      ) {
        throw new Error(
          "Selected resource is outside this account's authorized studio access scope."
        );
      }
    }
  }

  // 4. Add-ons (Lighting & Amenity Packages compable via Member Wallet OR staff-verified override)
  const normalizedAddons =
    input.addons && input.addons.length > 0
      ? input.addons
      : (input.addon_ids ?? []).map((id) => ({ addon_id: id, quantity: 1 }));
  const addonsBreakdown: CalculatedQuote["addons_breakdown"] = [];
  let addonsTotalCents = 0;

  if (normalizedAddons.length > 0) {
    const addonIds = normalizedAddons.map((a) => a.addon_id);
    const { data: dbAddons } = await supabase
      .from("addons")
      .select("*")
      .in("id", addonIds)
      .eq("is_active", true);

    const addonMap = new Map((dbAddons ?? []).map((a) => [a.id, a]));

    for (const item of normalizedAddons) {
      const addon = addonMap.get(item.addon_id);
      if (!addon || item.quantity < 1) continue;

      const isCompedByMembership = compedAddonIds.has(addon.id);
      const isCompedByStaff = staffCompedSet.has(addon.id);
      const isComped = isCompedByMembership || isCompedByStaff;
      let unitPrice = isComped ? 0 : addon.price_cents;

      if (!isComped) {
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
      }

      const lineTotal = unitPrice * item.quantity;
      addonsTotalCents += lineTotal;
      addonsBreakdown.push({
        addon_id: addon.id,
        name: isCompedByMembership
          ? `${addon.name} • Member Benefit : Complimentary`
          : isCompedByStaff
          ? `${addon.name} • Complimentary`
          : addon.name,
        quantity: item.quantity,
        unit_price_cents: unitPrice,
        total_price_cents: lineTotal,
        is_comped_perk: isComped,
      });
    }
  }

  // 5. Contractual Deviations: +40% Short-Notice Rush within five (5) days (120h)
  const hoursUntilStart = (primaryStart.getTime() - Date.now()) / 3_600_000;
  const shortNoticeRushCents =
    service.brand === "nmc" && hoursUntilStart > 0 && hoursUntilStart <= 120
      ? Math.round((baseSubtotalCents + overtimeSurchargeCents + addonsTotalCents) * 0.4)
      : 0;

  // 6. Five (5) Zone Travel Logistics & Buffers
  const baseBufBefore = service.resources?.default_buffer_before_mins ?? 0;
  const baseBufAfter = service.resources?.default_buffer_after_mins ?? 30;
  let travel = {
    zone: 1,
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
      throw new Error("A street address is required for on-location reservations.");
    }
    const { miles, minutes } = await computeGoogleRoute(input.location_address);
    const extraRtMiles = Math.max(0, (miles - 25) * 2);
    const mileageCents = Math.round(extraRtMiles * IRS_MILEAGE_CENTS);
    const startMinsOfDay = getEasternMinutesOfDay(primaryStart);
    const endMinsOfDay = getEasternMinutesOfDay(primaryEnd);
    const earlyOrLate = startMinsOfDay < 450 || endMinsOfDay > 1230;

    if (miles <= 25) {
      travel = {
        zone: 1,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 0,
        buffer_before_mins: Math.max(baseBufBefore, 30),
        buffer_after_mins: Math.max(baseBufAfter, 30),
        requires_overnight_hotel: false,
        requires_custom_approval: false,
      };
    } else if (miles <= 60) {
      travel = {
        zone: 2,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 25000 + mileageCents,
        buffer_before_mins: Math.max(baseBufBefore, 60),
        buffer_after_mins: Math.max(baseBufAfter, 60),
        requires_overnight_hotel: false,
        requires_custom_approval: false,
      };
    } else if (miles <= 120) {
      travel = {
        zone: 3,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 50000 + mileageCents,
        buffer_before_mins: Math.max(baseBufBefore, 120),
        buffer_after_mins: Math.max(baseBufAfter, 120),
        requires_overnight_hotel: earlyOrLate,
        requires_custom_approval: earlyOrLate,
      };
    } else if (miles <= 300) {
      const isDeepZone3 = miles > 180;
      travel = {
        zone: 4,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 75000 + mileageCents,
        buffer_before_mins: isDeepZone3 ? Math.max(180, startMinsOfDay) : 180,
        buffer_after_mins: isDeepZone3
          ? Math.max(180, 24 * 60 - endMinsOfDay + 12 * 60)
          : 180,
        requires_overnight_hotel: true,
        requires_custom_approval: true,
      };
    } else {
      travel = {
        zone: 5,
        distance_miles: miles,
        duration_mins: minutes,
        fee_cents: 145000,
        buffer_before_mins: startMinsOfDay + 24 * 60,
        buffer_after_mins:
          endMinsOfDay > 840
            ? 24 * 60 - endMinsOfDay + 24 * 60
            : 24 * 60 - endMinsOfDay + 14 * 60,
        requires_overnight_hotel: true,
        requires_custom_approval: true,
      };
    }
  }

  const grossSubtotalCents =
    baseSubtotalCents +
    overtimeSurchargeCents +
    addonsTotalCents +
    shortNoticeRushCents +
    travel.fee_cents;

  // 7. Corporate Accounts, Pure Net Terms ($5,000+ floor) & Prepaid Member Hours
  let corporateDiscountCents = 0;
  let waiveDeposit = false;
  let netTermsDays = 0;
  let prepaidHoursUsed = 0;
  let prepaidCreditCents = 0;

  if (resolvedCompanyId) {
    const { data: corp } = await supabase
      .from("corporate_accounts")
      .select("*")
      .eq("company_id", resolvedCompanyId)
      .eq("is_active", true)
      .maybeSingle();

    if (corp) {
      if (Number(corp.custom_discount_pct) > 0) {
        corporateDiscountCents = Math.round(
          grossSubtotalCents * (Number(corp.custom_discount_pct) / 100)
        );
      }
      waiveDeposit = Boolean(corp.waive_deposit);
      if (Number(corp.net_terms_days ?? 0) > 0 && grossSubtotalCents >= 500000) {
        netTermsDays = Number(corp.net_terms_days);
      }
    }
  }

  if ((input.prepaid_hours_to_apply ?? 0) > 0) {
    if (
      !walletRecord ||
      Number(walletRecord.available_hours) < input.prepaid_hours_to_apply!
    ) {
      throw new Error("Insufficient prepaid member hours available.");
    }
    prepaidHoursUsed = Math.min(input.prepaid_hours_to_apply!, hours);
    prepaidCreditCents = Math.round(prepaidHoursUsed * hourlyRateCents);
  }

  const remainingHoursAfterPrepaid = Math.max(0, hours - prepaidHoursUsed);
  const membershipDiscountCents =
    memberDiscountPct > 0 && remainingHoursAfterPrepaid > 0
      ? Math.round(
          remainingHoursAfterPrepaid * hourlyRateCents * (memberDiscountPct / 100)
        )
      : 0;

  const preIncentiveTotalCents = Math.max(
    0,
    grossSubtotalCents -
      corporateDiscountCents -
      prepaidCreditCents -
      membershipDiscountCents
  );

  // 8. Deposit & ACH-First High-Pass Routing (3DS enforced >= $1,000; zero PayPal)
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

  const achEligibleByLeadTime = businessDaysUntilStart >= 7;
  let tier: 1 | 2 | 3 = 1;
  let allowedRails: PaymentRail[] = [];
  let recommendedRail: PaymentRail = "card";

  if (netTermsDays > 0) {
    allowedRails = ["net_terms_invoice"];
    recommendedRail = "net_terms_invoice";
  } else if (preliminaryDepositCents === 0) {
    allowedRails = [input.mode === "vip_hold" ? "vip_hold" : "prepaid_hours"];
    recommendedRail = allowedRails[0];
  } else if (preliminaryDepositCents < 100000) {
    tier = 1;
    allowedRails = achEligibleByLeadTime ? ["us_bank_account", "card"] : ["card"];
    recommendedRail = achEligibleByLeadTime ? "us_bank_account" : "card";
  } else if (preliminaryDepositCents < 500000) {
    tier = 2;
    allowedRails = achEligibleByLeadTime ? ["us_bank_account", "card"] : ["card"];
    recommendedRail = achEligibleByLeadTime ? "us_bank_account" : "card";
  } else {
    tier = 3;
    allowedRails = achEligibleByLeadTime
      ? ["us_bank_account", "customer_balance"]
      : ["customer_balance"];
    recommendedRail = achEligibleByLeadTime
      ? "us_bank_account"
      : "customer_balance";
  }

  // 9. ACH Settlement Credits & Complimentary Amenity Packages (zero "Tier" labels)
  let achPerkLabel: string | null = null;
  let achSettlementCreditCents = 0;

  if (preliminaryDepositCents >= 750000) {
    achPerkLabel = "Direct Bank Settlement Credit (-$150.00)";
    if (input.selected_rail === "us_bank_account") achSettlementCreditCents = 15000;
  } else if (preliminaryDepositCents >= 500000) {
    achPerkLabel = "Direct Bank Settlement Credit (-$100.00)";
    if (input.selected_rail === "us_bank_account") achSettlementCreditCents = 10000;
  } else if (
    service.brand === "nmc" &&
    service.quadrant === "AB" &&
    baseSubtotalCents >= 260000
  ) {
    achPerkLabel =
      "Complimentary Priority 48-Hour Expedited First-Look Gallery ($780+ Value)";
  } else if (service.brand === "nmc" && baseSubtotalCents >= 160000) {
    achPerkLabel =
      "Complimentary 300 DPI High-Definition Master Print Files ($350 Value)";
  } else if (service.brand === "nfinity" && hours >= 8) {
    achPerkLabel = "Complimentary Studio Lighting Upgrade ($120 Value)";
  }

  const totalDueCents = Math.max(
    0,
    preIncentiveTotalCents - achSettlementCreditCents
  );
  const depositDueCents = Math.max(
    0,
    preliminaryDepositCents - achSettlementCreditCents
  );

  return {
    service,
    additional_services_breakdown: additionalBreakdown,
    total_days: 1 + extraDays.length,
    additional_days_breakdown: additionalDaysBreakdown,
    hours,
    business_days_until_start: businessDaysUntilStart,
    hourly_rate_cents: hourlyRateCents,
    base_subtotal_cents: baseSubtotalCents,
    overtime_surcharge_cents: overtimeSurchargeCents,
    addons_breakdown: addonsBreakdown,
    addons_total_cents: addonsTotalCents,
    short_notice_rush_cents: shortNoticeRushCents,
    travel,
    corporate_discount_cents: corporateDiscountCents,
    membership_discount_cents: membershipDiscountCents,
    ach_settlement_credit_cents: achSettlementCreditCents,
    ach_perk_label: achPerkLabel,
    prepaid_hours_used: prepaidHoursUsed,
    prepaid_credit_cents: prepaidCreditCents,
    net_terms_days: netTermsDays,
    total_due_cents: totalDueCents,
    deposit_due_cents: depositDueCents,
    balance_due_cents: Math.max(0, totalDueCents - depositDueCents),
    payment_routing: {
      tier,
      ach_eligible_by_lead_time: achEligibleByLeadTime,
      allowed_rails: allowedRails,
      recommended_rail: recommendedRail,
      requires_3ds: depositDueCents >= 100000,
    },
  };
}