import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { calculateBookingQuote, QuoteInput } from "../_shared/pricing.ts";

const ALLOWED_ORIGINS = new Set([
  "https://charlesnnamdi.com",
  "https://www.charlesnnamdi.com",
  "https://nfinitystudios.com",
  "https://www.nfinitystudios.com",
]);

function corsHeaders(req: Request) {
  const origin = req.headers.get("origin") ?? "";
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://charlesnnamdi.com",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders(req) });
  }

  try {
    const body: QuoteInput = await req.json();

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const quote = await calculateBookingQuote(supabase, body);

    // Check slot availability INCLUDING dynamic highway drive buffers
    const { data: isAvailable, error: availErr } = await supabase.rpc(
      "fn_check_slot_available",
      {
        p_resource_id: quote.service.primary_resource_id,
        p_starts_at: body.starts_at,
        p_ends_at: body.ends_at,
        p_custom_buffer_before: quote.travel.buffer_before_mins,
        p_custom_buffer_after: quote.travel.buffer_after_mins,
      }
    );

    if (availErr) throw availErr;

    return new Response(
      JSON.stringify({
        available: Boolean(isAvailable),
        quote,
      }),
      {
        status: 200,
        headers: { ...corsHeaders(req), "Content-Type": "application/json" },
      }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ error: (err as Error).message }),
      {
        status: 400,
        headers: { ...corsHeaders(req), "Content-Type": "application/json" },
      }
    );
  }
});
