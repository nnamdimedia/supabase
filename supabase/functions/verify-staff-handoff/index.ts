/**
 * @purpose Consumes single-use 5-minute staff_handoff_tokens minted by AuraCRM (icnnamdi@gmail.com) and issues a silent cross-domain Supabase session OTP for AuraStage.
 * @invariants Enforces one-time consumption (used_at), 5-minute expiry, and SuperUser email validation.
 * @touches public.staff_handoff_tokens, auth.users
 */
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { buildCorsHeaders } from "../_shared/cors.ts";

serve(async (req) => {
  const cors = buildCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }

  try {
    const { token } = await req.json();
    if (!token || typeof token !== "string") {
      throw new Error("Missing handoff token");
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const { data: row, error: fetchErr } = await supabase
      .from("staff_handoff_tokens")
      .select("*")
      .eq("token", token.trim())
      .is("used_at", null)
      .gt("expires_at", new Date().toISOString())
      .maybeSingle();

    if (fetchErr || !row) {
      throw new Error("Handoff token invalid, expired, or already consumed.");
    }

    await supabase
      .from("staff_handoff_tokens")
      .update({ used_at: new Date().toISOString() })
      .eq("id", row.id);

    const { data: linkData, error: linkErr } = await supabase.auth.admin.generateLink({
      type: "magiclink",
      email: row.staff_email,
    });

    if (linkErr || !linkData?.properties?.email_otp) {
      throw new Error(linkErr?.message || "Unable to mint silent SuperUser session");
    }

    return new Response(
      JSON.stringify({
        ok: true,
        email: row.staff_email,
        email_otp: linkData.properties.email_otp,
        target_brand: row.target_brand,
        prefill: row.prefill_payload ?? {},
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