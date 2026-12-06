import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

interface DeliveryAuditRequest {
  booking_id: string;
  action: "proof_approved" | "master_downloaded" | "license_issued";
  asset_label?: string;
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
    const body: DeliveryAuditRequest = await req.json();
    if (!body.booking_id || !body.action) {
      throw new Error("booking_id and action are required");
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "0.0.0.0";
    const userAgent = req.headers.get("user-agent") ?? "unknown";

    const { data: bk, error: fetchErr } = await supabase
      .from("bookings")
      .select("id, booking_number, total_due_cents, amount_paid_cents, amount_disputed_cents, deliverables_locked, proof_approved_at, delivered_at, delivery_audit_log")
      .eq("id", body.booking_id)
      .single();

    if (fetchErr || !bk) throw new Error("Booking not found");

    const unpaidCents = Math.max(0, (bk.total_due_cents ?? 0) - (bk.amount_paid_cents ?? 0));
    if (bk.deliverables_locked || unpaidCents > 0 || (bk.amount_disputed_cents ?? 0) > 0) {
      return new Response(
        JSON.stringify({
          error: "DELIVERABLES_LOCKED: Full payment with zero active disputes is required prior to asset or license release.",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      );
    }

    const nowIso = new Date().toISOString();
    const auditEntry = {
      timestamp: nowIso,
      action: body.action,
      asset_label: body.asset_label ?? null,
      ip: clientIp,
      user_agent: userAgent,
    };

    const nextAuditLog = [...(Array.isArray(bk.delivery_audit_log) ? bk.delivery_audit_log : []), auditEntry];

    const { data: updated, error: updErr } = await supabase
      .from("bookings")
      .update({
        proof_approved_at: body.action === "proof_approved" && !bk.proof_approved_at ? nowIso : bk.proof_approved_at,
        proof_approved_ip: body.action === "proof_approved" && !bk.proof_approved_at ? clientIp : undefined,
        delivered_at:
          (body.action === "master_downloaded" || body.action === "license_issued") && !bk.delivered_at
            ? nowIso
            : bk.delivered_at,
        delivery_audit_log: nextAuditLog,
      })
      .eq("id", bk.id)
      .select("id, booking_number, proof_approved_at, delivered_at, delivery_audit_log")
      .single();

    if (updErr) throw updErr;

    return new Response(JSON.stringify({ ok: true, booking: updated }), {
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