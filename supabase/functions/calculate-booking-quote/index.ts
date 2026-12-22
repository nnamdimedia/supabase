import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { buildCorsHeaders } from "../_shared/cors.ts";
import { calculateBookingQuote, QuoteInput } from "../_shared/pricing.ts";

serve(async (req) => {
  const cors = buildCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }

  try {
    const body: QuoteInput = await req.json();
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const quote = await calculateBookingQuote(supabase, body);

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

    let allSlotsAvailable = true;
    for (let i = 0; i < windowsToCheck.length && allSlotsAvailable; i++) {
      for (let j = i + 1; j < windowsToCheck.length; j++) {
        const a = windowsToCheck[i];
        const b = windowsToCheck[j];
        if (a.resource_id === b.resource_id) {
          const aS = new Date(a.starts_at).getTime();
          const aE = new Date(a.ends_at).getTime();
          const bS = new Date(b.starts_at).getTime();
          const bE = new Date(b.ends_at).getTime();
          if (aS < bE && bS < aE) {
            allSlotsAvailable = false;
            break;
          }
        }
      }
    }

    if (allSlotsAvailable) {
      for (const win of windowsToCheck) {
        const { data: winFree, error: availErr } = await supabase.rpc(
          "fn_check_slot_available",
          {
            p_resource_id: win.resource_id,
            p_starts_at: win.starts_at,
            p_ends_at: win.ends_at,
            p_custom_buffer_before: quote.travel.buffer_before_mins,
            p_custom_buffer_after: quote.travel.buffer_after_mins,
          }
        );
        if (availErr) throw availErr;
        if (!winFree) {
          allSlotsAvailable = false;
          break;
        }
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        available: allSlotsAvailable,
        quote,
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