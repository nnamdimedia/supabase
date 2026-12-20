/**
 * @purpose Initializes an AuraStore commercial license order and ACH-first Stripe Checkout Session to unlock archival masters on a folio.
 * @invariants Enforces authenticated client/collaborator access, explicit terms acceptance + IP capture, 3DS >= $1,000, zero PayPal, and [NMC/NS]#[YY][MM][CODE][SEQ4] IDs.
 * @touches folios, folio_license_tiers, folio_orders, portal_accounts, folio_collaborators, Stripe Checkout API
 */
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@17.3.0?target=deno";
import { buildCorsHeaders } from "../_shared/cors.ts";

interface LicenseCheckoutRequest {
  folio_id: string;
  tier_id: string;
  terms_accepted: boolean;
  success_url: string;
  cancel_url: string;
}

function mintLicenseCertificateId(brand: string, slug: string, orderId: string, issuedAtIso: string): string {
  const prefix = brand === "nfinity" ? "NS" : "NMC";
  const dt = new Date(issuedAtIso);
  const yy = String(dt.getUTCFullYear()).slice(-2);
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const cleanCode = (slug || "WORK")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 4)
    .padEnd(4, "X");
  const seq4 = orderId.replace(/-/g, "").slice(0, 4).toUpperCase().padEnd(4, "0");
  return `${prefix}#${yy}${mm}${cleanCode}${seq4}`;
}

serve(async (req) => {
  const cors = buildCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }

  try {
    const authHeader = req.headers.get("authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      return new Response(JSON.stringify({ error: "Missing Bearer token" }), {
        status: 401,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    const body: LicenseCheckoutRequest = await req.json();
    if (!body.folio_id || !body.tier_id) {
      throw new Error("folio_id and tier_id are required.");
    }
    if (!body.terms_accepted) {
      throw new Error("You must review and accept the commercial usage license terms before checkout.");
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const { data: userRes, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userRes?.user) {
      return new Response(JSON.stringify({ error: "Invalid or expired session" }), {
        status: 401,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }
    const authUser = userRes.user;

    const [{ data: folio, error: folioErr }, { data: tier, error: tierErr }] = await Promise.all([
      supabase.from("folios").select("*").eq("id", body.folio_id).single(),
      supabase
        .from("folio_license_tiers")
        .select("*")
        .eq("id", body.tier_id)
        .eq("folio_id", body.folio_id)
        .eq("is_active", true)
        .single(),
    ]);

    if (folioErr || !folio) throw new Error("Folio not found.");
    if (tierErr || !tier) throw new Error("Selected commercial license tier not found or inactive.");

    const { data: accounts } = await supabase
      .from("portal_accounts")
      .select("role, contact_id, company_id")
      .eq("auth_user_id", authUser.id);

    const isStaff = (accounts ?? []).some((a) =>
      ["admin", "staff", "owner"].includes(String(a.role))
    );
    const allowedContactIds = new Set((accounts ?? []).map((a) => a.contact_id).filter(Boolean));
    const allowedCompanyIds = new Set((accounts ?? []).map((a) => a.company_id).filter(Boolean));

    let authorized =
      isStaff ||
      (folio.status !== "draft" &&
        ((folio.contact_id && allowedContactIds.has(folio.contact_id)) ||
          (folio.company_id && allowedCompanyIds.has(folio.company_id))));

    if (!authorized && folio.status !== "draft") {
      const { data: collab } = await supabase
        .from("folio_collaborators")
        .select("id")
        .eq("folio_id", folio.id)
        .or(`auth_user_id.eq.${authUser.id},email.ilike.${authUser.email ?? ""}`)
        .limit(1)
        .maybeSingle();
      authorized = Boolean(collab);
    }

    if (!authorized) {
      return new Response(JSON.stringify({ error: "FORBIDDEN_FOLIO_ACCESS" }), {
        status: 403,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "0.0.0.0";
    const nowIso = new Date().toISOString();

    if (!folio.release_accepted_at) {
      await supabase
        .from("folios")
        .update({
          release_accepted_at: nowIso,
          release_accepted_ip: clientIp,
          release_accepted_by: authUser.id,
        })
        .eq("id", folio.id);
    }

    const resolvedContactId =
      folio.contact_id ?? (accounts ?? []).find((a) => a.contact_id)?.contact_id ?? null;
    const resolvedCompanyId =
      folio.company_id ?? (accounts ?? []).find((a) => a.company_id)?.company_id ?? null;

    if (tier.price_cents === 0) {
      const orderId = crypto.randomUUID();
      const certNum = mintLicenseCertificateId(folio.brand, folio.slug, orderId, nowIso);

      const { data: order, error: ordErr } = await supabase
        .from("folio_orders")
        .insert({
          id: orderId,
          folio_id: folio.id,
          tier_id: tier.id,
          contact_id: resolvedContactId,
          company_id: resolvedCompanyId,
          amount_cents: 0,
          status: "paid",
          license_certificate_number: certNum,
          license_scope: tier.license_scope ?? {},
          terms_accepted_at: nowIso,
          terms_accepted_ip: clientIp,
          issued_at: nowIso,
        })
        .select("*")
        .single();
      if (ordErr) throw ordErr;

      await supabase
        .from("folios")
        .update({ downloads_unlocked: true, updated_at: nowIso })
        .eq("id", folio.id);

      return new Response(
        JSON.stringify({ ok: true, order, checkout_url: null }),
        { status: 200, headers: { ...cors, "Content-Type": "application/json" } }
      );
    }

    const { data: order, error: ordErr } = await supabase
      .from("folio_orders")
      .insert({
        folio_id: folio.id,
        tier_id: tier.id,
        contact_id: resolvedContactId,
        company_id: resolvedCompanyId,
        amount_cents: tier.price_cents,
        status: "pending",
        license_scope: tier.license_scope ?? {},
        terms_accepted_at: nowIso,
        terms_accepted_ip: clientIp,
      })
      .select("*")
      .single();
    if (ordErr || !order) throw ordErr ?? new Error("Failed to initialize license order.");

    const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
      apiVersion: "2024-06-20",
    });

    const require3ds = tier.price_cents >= 100000;
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: authUser.email ?? undefined,
      payment_method_types: ["us_bank_account", "card"],
      payment_method_options: {
        us_bank_account: {
          financial_connections: { permissions: ["payment_method", "balances"] },
        },
        ...(require3ds
          ? { card: { request_three_d_secure: "any" } }
          : {}),
      },
      line_items: [
        {
          price_data: {
            currency: "usd",
            unit_amount: tier.price_cents,
            product_data: {
              name: `${folio.title} — ${tier.label}`,
              description: tier.usage_terms.slice(0, 450),
            },
          },
          quantity: 1,
        },
      ],
      metadata: {
        folio_order_id: order.id,
        folio_id: folio.id,
        tier_id: tier.id,
        tier_code: tier.tier_code,
      },
      payment_intent_data: {
        metadata: {
          folio_order_id: order.id,
          folio_id: folio.id,
          tier_id: tier.id,
        },
      },
      success_url: body.success_url,
      cancel_url: body.cancel_url,
    });

    await supabase
      .from("folio_orders")
      .update({ stripe_checkout_session_id: session.id })
      .eq("id", order.id);

    return new Response(
      JSON.stringify({
        ok: true,
        order,
        checkout_url: session.url,
        session_id: session.id,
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