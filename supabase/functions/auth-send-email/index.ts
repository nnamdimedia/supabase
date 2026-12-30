/**
 * @purpose Supabase Send Email Auth Hook dispatching brand-isolated 6-digit OTP credentials via Resend.
 * @invariants Verifies Standard Webhooks signature via SEND_EMAIL_HOOK_SECRET, detects NMC vs Nfinity from redirect_to, and omits {Full Code} cleanly when absent.
 * @touches Supabase Auth Hooks, _shared/mailer.ts, Resend API
 */
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { Webhook } from "https://esm.sh/standardwebhooks@1.0.0";
import { sendBrandEmail, type BrandKey } from "../_shared/mailer.ts";

interface AuthHookPayload {
  user: {
    email: string;
    new_email?: string;
  };
  email_data: {
    token: string;
    token_hash: string;
    redirect_to: string;
    email_action_type: string;
    site_url: string;
    token_new?: string;
    token_hash_new?: string;
  };
}

function detectBrandAndCode(redirectTo: string): { brand: BrandKey; fullCode: string } {
  const lower = (redirectTo || "").toLowerCase();
  const brand: BrandKey = lower.includes("nfinity") ? "nfinity" : "nmc";
  let fullCode = "";
  try {
    const parsed = new URL(redirectTo);
    fullCode = (
      parsed.searchParams.get("code") ||
      parsed.searchParams.get("folio") ||
      ""
    ).trim();
  } catch {
    fullCode = "";
  }
  return { brand, fullCode };
}

function buildAuthEmailContent(params: {
  brand: BrandKey;
  fullCode: string;
  token: string;
  verifyUrl: string;
  actionType?: string;
}): { subject: string; html: string } {
  const codeSegment = params.fullCode ? ` ${params.fullCode}` : "";
  if (params.actionType === "recovery") {
    const isNs = params.brand === "nfinity";
    const bg = isNs ? "#F6F5F0" : "#0B0B0D";
    const ink = isNs ? "#0D0D0E" : "#F6F5F0";
    const muted = isNs ? "#5C5B57" : "#9E9C95";
    const border = isNs ? "#DCDAD2" : "#26262B";
    const boxBg = isNs ? "#FFFFFF" : "#141418";
    return {
      subject: isNs ? "Nfinity Studios | Password Reset Credential" : "Nnamdi Media | Password Reset Credential",
      html: `<div style="font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:36px 28px;background:${bg};color:${ink};border:1px solid ${border};line-height:1.6;">
        <div style="font-size:10px;letter-spacing:0.22em;text-transform:uppercase;color:${muted};margin-bottom:18px;">${isNs ? "N F I N I T Y &nbsp; S T U D I O S" : "N N A M D I &nbsp; M E D I A"}</div>
        <p style="font-size:15px;margin:0 0 20px;color:${ink};">Enter the six (6) digit verification code below inside your login screen to set a new password:</p>
        <div style="text-align:center;margin:24px 0;padding:18px 16px;background:${boxBg};border:1px solid ${border};">
          <span style="font-family:'JetBrains Mono',ui-monospace,monospace;font-size:32px;font-weight:700;letter-spacing:0.28em;color:${ink};">${params.token}</span>
        </div>
        <p style="font-size:12px;color:${muted};margin:16px 0 0;">Or verify directly on this device: <a href="${params.verifyUrl}" style="color:${ink};text-decoration:underline;">Continue Password Reset</a></p>
      </div>`,
    };
  }

  if (params.brand === "nfinity") {
    return {
      subject: `Nfinity Studios${codeSegment} | Production Portal`,
      html: `<div style="font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:36px 28px;background:#F6F5F0;color:#0D0D0E;border:1px solid #DCDAD2;line-height:1.6;">
        <div style="font-size:10px;letter-spacing:0.22em;text-transform:uppercase;color:#5C5B57;margin-bottom:18px;">
          N F I N I T Y &nbsp; S T U D I O S
        </div>
        <p style="font-size:15px;margin:0 0 24px;color:#0D0D0E;">
          Your login credentials have been confirmed. Please enter your six-digit code below to access your production portal:
        </p>
        <div style="text-align:center;margin:28px 0;padding:20px 16px;background:#FFFFFF;border:1px solid #DCDAD2;">
          <span style="font-family:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,monospace;font-size:32px;font-weight:700;letter-spacing:0.28em;color:#0D0D0E;">
            ${params.token}
          </span>
        </div>
        <p style="font-size:12px;color:#5C5B57;margin:20px 0 0;">
          Or open directly on this device: <a href="${params.verifyUrl}" style="color:#0D0D0E;text-decoration:underline;">Enter Production Portal</a>
        </p>
        <div style="margin-top:28px;padding-top:14px;border-top:1px solid #DCDAD2;font-size:10px;letter-spacing:0.12em;text-transform:uppercase;color:#5C5B57;">
          Nfinity Studios, LLC; 2530 Spring Grove Avenue, Suite #2G; Cincinnati, Ohio 45214
        </div>
      </div>`,
    };
  }

  return {
    subject: `AuraFolio${codeSegment} | Viewing Gallery`,
    html: `<div style="font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:36px 28px;background:#0B0B0D;color:#F6F5F0;border:1px solid #26262B;line-height:1.6;">
      <div style="font-size:10px;letter-spacing:0.22em;text-transform:uppercase;color:#9E9C95;margin-bottom:18px;">
        N N A M D I &nbsp; M E D I A &nbsp; · &nbsp; A U R A F O L I O
      </div>
      <p style="font-size:15px;margin:0 0 24px;color:#F6F5F0;">
        Your login credentials have been confirmed. Please enter your six-digit code below to access your private gallery:
      </p>
      <div style="text-align:center;margin:28px 0;padding:20px 16px;background:#141418;border:1px solid #2A2A30;">
        <span style="font-family:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,monospace;font-size:32px;font-weight:700;letter-spacing:0.28em;color:#F6F5F0;">
          ${params.token}
        </span>
      </div>
      <p style="font-size:12px;color:#9E9C95;margin:20px 0 0;">
        Or open directly on this device: <a href="${params.verifyUrl}" style="color:#F6F5F0;text-decoration:underline;">Enter Viewing Gallery</a>
      </p>
      <div style="margin-top:28px;padding-top:14px;border-top:1px solid #26262B;font-size:10px;letter-spacing:0.12em;text-transform:uppercase;color:#9E9C95;">
        Nnamdi Media Consultants, LLC
      </div>
    </div>`,
  };
}

serve(async (req) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const rawBody = await req.text();
    const rawHookSecret = (Deno.env.get("SEND_EMAIL_HOOK_SECRET") ?? "")
      .replace(/^v1,whsec_/, "")
      .replace(/^whsec_/, "");

    if (!rawHookSecret) {
      throw new Error("Missing SEND_EMAIL_HOOK_SECRET");
    }

    const wh = new Webhook(rawHookSecret);
    const payload = wh.verify(rawBody, Object.fromEntries(req.headers)) as AuthHookPayload;

    const { user, email_data } = payload;
    const actionType = email_data.email_action_type || "magiclink";
    const redirectTo = email_data.redirect_to || email_data.site_url || "https://portal.charlesnnamdi.com";
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const { brand, fullCode } = detectBrandAndCode(redirectTo);

    const dispatches =
      actionType === "email_change" && user.new_email
        ? [
            {
              to: user.email,
              token: email_data.token_new || email_data.token,
              tokenHash: email_data.token_hash_new || email_data.token_hash,
            },
            {
              to: user.new_email,
              token: email_data.token,
              tokenHash: email_data.token_hash,
            },
          ]
        : [
            {
              to: user.email,
              token: email_data.token,
              tokenHash: email_data.token_hash,
            },
          ];

    for (const item of dispatches.filter((d) => d.token && d.tokenHash)) {
      const verifyUrl = `${supabaseUrl}/auth/v1/verify?token=${encodeURIComponent(
        item.tokenHash
      )}&type=${encodeURIComponent(actionType)}&redirect_to=${encodeURIComponent(redirectTo)}`;

      const { subject, html } = buildAuthEmailContent({
        brand,
        fullCode,
        token: item.token,
        verifyUrl,
        actionType,
      });

      const res = await sendBrandEmail({
        brand,
        category: `auth_${actionType}`,
        to: item.to,
        subject,
        html,
        referenceCode: fullCode || undefined,
        idempotencyKey: `auth-${item.tokenHash}`,
      });

      if (!res.ok) {
        return new Response(
          JSON.stringify({ error: { http_code: 500, message: res.error || "Failed to send auth email" } }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("auth-send-email hook error:", err);
    return new Response(
      JSON.stringify({
        error: {
          http_code: 401,
          message: err instanceof Error ? err.message : String(err),
        },
      }),
      { status: 401, headers: { "Content-Type": "application/json" } }
    );
  }
});
