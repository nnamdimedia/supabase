import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@17.3.0?target=deno";
import { buildCorsHeaders } from "../_shared/cors.ts";
import { getGoogleAccessToken, toBase64Url } from "../_shared/google-auth.ts";

async function sendEmail(to: string, subject: string, htmlBody: string) {
  const accessToken = await getGoogleAccessToken();
  const senderEmail = Deno.env.get("BOOKING_SENDER_EMAIL") || "booking@charlesnnamdi.com";
  const encodedSubject = `=?UTF-8?B?${btoa(unescape(encodeURIComponent(subject)))}?=`;

  const rawMime = [
    `From: "Nnamdi Media Group" <${senderEmail}>`,
    `Reply-To: "Nnamdi Media Group" <${senderEmail}>`,
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    "MIME-Version: 1.0",
    'Content-Type: text/html; charset="UTF-8"',
    "",
    htmlBody,
  ].join("\r\n");

  const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ raw: toBase64Url(rawMime) }),
  });

  if (!res.ok) throw new Error(`Email dispatch failed: ${await res.text()}`);
}

serve(async (req) => {
  const cors = buildCorsHeaders(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  try {
    const body = await req.json();
    const action = body.action as string;

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // ------------------------------------------------------------------------
    // 1. UPSERT / REVISE ESTIMATE (v1, v2, v3) & OPTIONAL DISPATCH
    // ------------------------------------------------------------------------
    if (action === "upsert_estimate") {
      const est = body.estimate;
      const lineItems = Array.isArray(est.line_items) ? est.line_items : [];

      let feesTotalCents = 0;
      let expensesTotalCents = 0;

      for (const item of lineItems) {
        const lineTotal = Math.round(Number(item.qty || 1) * Number(item.unit_price_cents || 0));
        item.total_cents = lineTotal;
        if (item.category === "Fees") {
          feesTotalCents += lineTotal;
        } else {
          expensesTotalCents += lineTotal;
        }
      }

      const subtotalCents = feesTotalCents + expensesTotalCents;
      const discountCents = Math.max(0, Number(est.discount_cents || 0));
      const taxableBase = Math.max(0, subtotalCents - discountCents);
      const taxRatePct = Number(est.tax_rate_pct || 0);
      const taxCents = Math.round(taxableBase * (taxRatePct / 100));
      const totalCents = taxableBase + taxCents;
      const retainerPct = Number(est.retainer_percent ?? 50);
      const netTermsDays = Number(est.net_terms_days ?? 0);
      const retainerDueCents =
        netTermsDays > 0 ? 0 : Math.round(totalCents * (retainerPct / 100));

      const estimateNumber =
        est.estimate_number ||
        `EST-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;

      if (est.supersede_previous_id) {
        await supabase
          .from("estimates")
          .update({ status: "superseded", updated_at: new Date().toISOString() })
          .eq("id", est.supersede_previous_id);
      }

      const payload = {
        estimate_number: estimateNumber,
        project_code: est.project_code || null,
        revision_number: Number(est.revision_number || 1),
        parent_estimate_id: est.parent_estimate_id || null,
        brand: est.brand || "nmc",
        quadrant: est.quadrant || "AB",
        status: body.send_now ? "sent" : est.status || "draft",
        contact_id: est.contact_id || null,
        company_id: est.company_id || null,
        booking_id: est.booking_id || null,
        client_name: est.client_name,
        client_email: est.client_email,
        client_phone: est.client_phone || null,
        client_company: est.client_company || null,
        client_address: est.client_address || null,
        project_title: est.project_title,
        project_description: est.project_description || null,
        shoot_starts_at: est.shoot_starts_at || null,
        shoot_ends_at: est.shoot_ends_at || null,
        location_mode: est.location_mode || "in_studio",
        location_address: est.location_address || null,
        line_items: lineItems,
        fees_total_cents: feesTotalCents,
        expenses_total_cents: expensesTotalCents,
        subtotal_cents: subtotalCents,
        discount_cents: discountCents,
        discount_label: est.discount_label || null,
        tax_rate_pct: taxRatePct,
        tax_cents: taxCents,
        total_cents: totalCents,
        retainer_percent: retainerPct,
        retainer_due_cents: retainerDueCents,
        net_terms_days: netTermsDays,
        po_number: est.po_number || null,
        license_scope: est.license_scope || {},
        notes: est.notes || null,
        updated_at: new Date().toISOString(),
      };

      const { data: saved, error } = est.id
        ? await supabase.from("estimates").update(payload).eq("id", est.id).select().single()
        : await supabase.from("estimates").insert(payload).select().single();

      if (error) throw error;

      const baseOrigin =
        saved.brand === "nfinity"
          ? "https://book.nfinitystudios.com"
          : "https://portal.charlesnnamdi.com";
      const shareUrl = `${baseOrigin}/estimate/${saved.public_token}`;

      if (body.send_now && saved.client_email) {
        await sendEmail(
          saved.client_email,
          `Production Estimate & License Agreement — ${saved.project_title} (${saved.estimate_number} v${saved.revision_number})`,
          `<div style="font-family:sans-serif;max-width:620px;color:#111;">
            <p style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#666;">${
              saved.brand === "nfinity" ? "NFINITY STUDIOS" : "NNAMDI MEDIA GROUP"
            }</p>
            <h2 style="margin-top:4px;">${saved.project_title} (${saved.estimate_number} · Rev ${saved.revision_number})</h2>
            <p>${saved.client_name}, your itemized production estimate and commercial usage license are ready for review and execution.</p>
            <ul>
              <li><strong>Total Estimate (USD):</strong> $${(saved.total_cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}</li>
              <li><strong>${saved.net_terms_days > 0 ? `Terms: Net ${saved.net_terms_days}` : `Advance Retainer (${saved.retainer_percent}%):`}</strong> ${
                saved.net_terms_days > 0
                  ? "Invoiced upon signature"
                  : `$${(saved.retainer_due_cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`
              }</li>
              <li><strong>Valid Through:</strong> ${new Date(saved.valid_until).toLocaleDateString("en-US")} (15 Days)</li>
            </ul>
            <p><a href="${shareUrl}" style="display:inline-block;background:#0B0B0D;color:#F6F5F0;padding:13px 22px;text-decoration:none;font-weight:600;">Review, Sign &amp; Execute Estimate →</a></p>
          </div>`
        );
      }

      return new Response(
        JSON.stringify({ ok: true, estimate: saved, share_url: shareUrl }),
        { status: 200, headers: { ...cors, "Content-Type": "application/json" } }
      );
    }

    // ------------------------------------------------------------------------
    // 2. PUBLIC CLIENT ACCEPTANCE, E-SIGNATURE & STRIPE PAYMENT INITIALIZATION
    // ------------------------------------------------------------------------
    if (action === "accept_and_checkout") {
      const { token, signed_name, signed_title, payment_rail, pay_in_full } = body;
      if (!token || !signed_name?.trim()) {
        throw new Error("Estimate token and authorized signatory name are required.");
      }

      const { data: est, error: fetchErr } = await supabase
        .from("estimates")
        .select("*")
        .eq("public_token", token)
        .single();

      if (fetchErr || !est) throw new Error("Estimate not found.");
      if (est.status === "superseded" || est.status === "expired") {
        throw new Error(`This estimate revision is ${est.status}. Request the active link.`);
      }

      const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "0.0.0.0";
      const userAgent = req.headers.get("user-agent") ?? "unknown";

      const { data: contactId } = await supabase.rpc("fn_upsert_booking_contact", {
        p_email: est.client_email,
        p_full_name: est.client_name,
        p_phone: est.client_phone ?? null,
      });

      const chargeCents =
        est.net_terms_days > 0
          ? 0
          : pay_in_full
          ? est.total_cents
          : est.retainer_due_cents;

      await supabase
        .from("estimates")
        .update({
          status: "accepted",
          contact_id: contactId ?? est.contact_id,
          accepted_at: new Date().toISOString(),
          accepted_by_name: signed_name.trim(),
          accepted_by_title: signed_title?.trim() || null,
          accepted_ip: clientIp,
          accepted_user_agent: userAgent,
          updated_at: new Date().toISOString(),
        })
        .eq("id", est.id);

      const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
        apiVersion: "2024-06-20",
      });

      const customer = await stripe.customers.create({
        email: est.client_email,
        name: est.client_name,
        metadata: { contact_id: contactId ?? "", estimate_id: est.id },
      });

      if (est.net_terms_days > 0) {
        const inv = await stripe.invoices.create({
          customer: customer.id,
          collection_method: "send_invoice",
          days_until_due: est.net_terms_days,
          metadata: { estimate_id: est.id, estimate_number: est.estimate_number },
          payment_settings: { payment_method_types: ["us_bank_account", "customer_balance"] },
        });
        await stripe.invoiceItems.create({
          customer: customer.id,
          invoice: inv.id,
          amount: est.total_cents,
          currency: "usd",
          description: `${est.estimate_number} (v${est.revision_number}) — ${est.project_title}`,
        });
        const finalized = await stripe.invoices.finalizeInvoice(inv.id);
        await stripe.invoices.sendInvoice(finalized.id);

        await supabase
          .from("estimates")
          .update({
            stripe_invoice_id: finalized.id,
            stripe_invoice_url: finalized.hosted_invoice_url,
          })
          .eq("id", est.id);

        return new Response(
          JSON.stringify({
            ok: true,
            mode: "net_terms_invoice",
            hosted_invoice_url: finalized.hosted_invoice_url,
          }),
          { status: 200, headers: { ...cors, "Content-Type": "application/json" } }
        );
      }

      const activeRail =
        payment_rail === "us_bank_account" || payment_rail === "customer_balance"
          ? payment_rail
          : "card";

      const pi = await stripe.paymentIntents.create({
        amount: chargeCents,
        currency: "usd",
        customer: customer.id,
        description: `${est.estimate_number} (v${est.revision_number}) — ${est.project_title}`,
        payment_method_types: [activeRail],
        setup_future_usage: activeRail === "customer_balance" ? undefined : "off_session",
        ...(activeRail === "card" && chargeCents >= 100000
          ? { payment_method_options: { card: { request_three_d_secure: "any" } } }
          : {}),
        ...(activeRail === "customer_balance"
          ? {
              payment_method_options: {
                customer_balance: {
                  funding_type: "bank_transfer",
                  bank_transfer: { type: "us_bank_transfer" },
                },
              },
            }
          : {}),
        metadata: {
          estimate_id: est.id,
          estimate_number: est.estimate_number,
          contact_id: contactId ?? "",
          purpose: pay_in_full ? "estimate_full" : "estimate_retainer",
        },
      });

      return new Response(
        JSON.stringify({
          ok: true,
          mode: "payment_intent",
          client_secret: pi.client_secret,
          amount_cents: chargeCents,
          payment_rail: activeRail,
        }),
        { status: 200, headers: { ...cors, "Content-Type": "application/json" } }
      );
    }

    // ------------------------------------------------------------------------
    // 3. ON-DEMAND SLOANE AI DEAL CONSULT
    // ------------------------------------------------------------------------
    if (action === "ai_consult") {
      const { estimate, question } = body;
      const geminiKey = Deno.env.get("GEMINI_API_KEY");

      const systemPrompt = [
        "You are Sloane, Chief of Staff to Charles Nnamdi (Principal, Nnamdi Media Group & Nfinity Studios).",
        "Evaluate the draft commercial estimate using Bain MECE discipline (AA/AB NMC Authorship vs BA/BB Nfinity Facility),",
        "scope-over-discounting (never apologize for rates; adjust hours/deliverables if a buyer has a cap),",
        "20% Production Management Fee on third-party crew/rentals, 5-Zone travel from 2530 Spring Grove Ave Cincinnati,",
        "and strict usage licensing protection (500% unauthorized use, 40% Credit Kill Fee).",
        "Provide: (1) Margin & Licensing Audit, (2) Scope-Adjusted Counter-Offer Options, and (3) Concise Executive Cover Note.",
      ].join(" ");

      if (!geminiKey) {
        return new Response(
          JSON.stringify({
            ok: true,
            advice:
              "Sloane Deal Check (Rule-Based Mode — add GEMINI_API_KEY in Supabase secrets for live LLM synthesis):\n" +
              "• Verify third-party Crew/Equipment lines include your 20% Production Management Fee.\n" +
              "• Confirm Usage License matches actual distribution (Collateral/Publicity vs. paid Advertising/OOH).\n" +
              "• If negotiating against a fixed client cap, reduce deliverable count or production hours rather than discounting your Principal creative fee.",
          }),
          { status: 200, headers: { ...cors, "Content-Type": "application/json" } }
        );
      }

      const llmRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [
              {
                role: "user",
                parts: [
                  {
                    text: `Draft Estimate JSON:\n${JSON.stringify(estimate, null, 2)}\n\nFounder Question: ${
                      question || "Stress-test margins, licensing, and negotiation posture."
                    }`,
                  },
                ],
              },
            ],
          }),
        }
      );

      const llmData = await llmRes.json();
      const advice =
        llmData?.candidates?.[0]?.content?.parts?.[0]?.text ??
        "Unable to synthesize deal consult response.";

      return new Response(
        JSON.stringify({ ok: true, advice }),
        { status: 200, headers: { ...cors, "Content-Type": "application/json" } }
      );
    }

    throw new Error(`Unsupported estimate action: ${action}`);
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: (err as Error).message }),
      { status: 400, headers: { ...cors, "Content-Type": "application/json" } }
    );
  }
});