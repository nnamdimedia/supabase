/**
 * @purpose Multi-brand Resend email router separating Nnamdi Media Consultants, LLC and Nfinity Studios, LLC senders with permanent Postgres audit logging.
 * @invariants Routes NMC to concierge@charlesnnamdi.com and Nfinity Studios to concierge@nfinitystudios.com; never throws uncaught errors during webhook retries.
 * @touches Resend API, public.email_dispatch_log, auth-send-email, payment-webhooks
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

export type BrandKey = "nmc" | "nfinity";

export interface BrandSenderProfile {
  brand: BrandKey;
  from: string;
  replyTo: string;
  legalName: string;
  displayBrand: string;
  executionLine: string;
}

export function resolveBrandSender(brandInput?: string | null): BrandSenderProfile {
  const normalized = String(brandInput || "nmc").toLowerCase();
  if (normalized === "nfinity" || normalized.includes("nfinity")) {
    return {
      brand: "nfinity",
      from: "Nfinity Studios <concierge@nfinitystudios.com>",
      replyTo: "concierge@nfinitystudios.com",
      legalName: "Nfinity Studios, LLC",
      displayBrand: "Nfinity Studios",
      executionLine: "Principal; Nfinity Studios, LLC",
    };
  }
  return {
    brand: "nmc",
    from: "Nnamdi Media <concierge@charlesnnamdi.com>",
    replyTo: "concierge@charlesnnamdi.com",
    legalName: "Nnamdi Media Consultants, LLC",
    displayBrand: "Nnamdi Media",
    executionLine: "Principal; Nnamdi Media Consultants, LLC",
  };
}

export interface SendBrandEmailParams {
  brand?: string | null;
  category: string;
  to: string | string[];
  cc?: string[];
  subject: string;
  html: string;
  referenceCode?: string;
  idempotencyKey?: string;
}

export async function sendBrandEmail(params: SendBrandEmailParams): Promise<{
  ok: boolean;
  messageId?: string;
  error?: string;
}> {
  const resendKey = Deno.env.get("RESEND_API_KEY");
  const sender = resolveBrandSender(params.brand);
  const recipients = Array.isArray(params.to) ? params.to.filter(Boolean) : [params.to].filter(Boolean);

  if (!resendKey || recipients.length === 0) {
    return { ok: false, error: "Missing RESEND_API_KEY or recipient" };
  }

  let messageId: string | undefined;
  let errorDetail: string | undefined;

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
        ...(params.idempotencyKey ? { "Idempotency-Key": params.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: sender.from,
        reply_to: sender.replyTo,
        to: recipients,
        ...(params.cc && params.cc.length > 0 ? { cc: params.cc } : {}),
        subject: params.subject,
        html: params.html,
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      errorDetail = data?.message || data?.name || `HTTP ${res.status}`;
      console.error("Resend dispatch error:", errorDetail);
    } else {
      messageId = data?.id;
    }
  } catch (err) {
    errorDetail = err instanceof Error ? err.message : String(err);
    console.error("Resend network exception:", errorDetail);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (supabaseUrl && serviceKey) {
      const admin = createClient(supabaseUrl, serviceKey);
      await admin.from("email_dispatch_log").insert({
        brand: sender.brand,
        category: params.category,
        from_address: sender.from,
        recipient_email: recipients.join(", "),
        subject: params.subject,
        resend_message_id: messageId ?? null,
        reference_code: params.referenceCode ?? null,
        status: errorDetail ? "failed" : "sent",
        error_detail: errorDetail ?? null,
      });
    }
  } catch (logErr) {
    console.warn("email_dispatch_log insert skipped:", logErr);
  }

  return errorDetail ? { ok: false, error: errorDetail } : { ok: true, messageId };
}