import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface AssetAccessRequest {
  folio_id: string;
  plate_id: string;
  asset_kind: "proof" | "master";
  accept_release?: boolean;
}

// Pure WebCrypto AWS SigV4 Presigner for Cloudflare R2 (Zero external SDK dependencies)
async function hmacSha256(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const rawKey = key instanceof Uint8Array ? key : new Uint8Array(key);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function signR2GetUrl(params: {
  accountId: string;
  bucket: string;
  objectKey: string;
  accessKeyId: string;
  secretAccessKey: string;
  expiresSeconds: number;
  downloadFilename?: string;
}): Promise<string> {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = "auto";
  const service = "s3";
  const host = `${params.accountId}.r2.cloudflarestorage.com`;
  const encodedKey = params.objectKey
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const canonicalUri = `/${params.bucket}/${encodedKey}`;
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  const queryParams = new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${params.accessKeyId}/${credentialScope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(params.expiresSeconds),
    "X-Amz-SignedHeaders": "host",
  });
  if (params.downloadFilename) {
    queryParams.set(
      "response-content-disposition",
      `attachment; filename="${params.downloadFilename.replace(/"/g, "")}"`
    );
  }

  const sortedQuery = Array.from(queryParams.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");

  const canonicalRequest = [
    "GET",
    canonicalUri,
    sortedQuery,
    `host:${host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const canonicalHashBuf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalRequest)
  );

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    toHex(canonicalHashBuf),
  ].join("\n");

  const kDate = await hmacSha256(new TextEncoder().encode(`AWS4${params.secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  return `https://${host}${canonicalUri}?${sortedQuery}&X-Amz-Signature=${signature}`;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      return new Response(JSON.stringify({ error: "Missing Bearer token" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const { data: userRes, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userRes?.user) {
      return new Response(JSON.stringify({ error: "Invalid or expired session" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const authUser = userRes.user;

    const body: AssetAccessRequest = await req.json();
    if (!body.folio_id || !body.plate_id || !body.asset_kind) {
      throw new Error("folio_id, plate_id, and asset_kind are required");
    }

    // Check portal_accounts role & scope
    const { data: accounts } = await supabase
      .from("portal_accounts")
      .select("role, contact_id, company_id")
      .eq("auth_user_id", authUser.id);

    const isStaff = (accounts ?? []).some((a) => ["admin", "staff", "owner"].includes(String(a.role))); const isClient = !isStaff;
    const allowedContactIds = new Set((accounts ?? []).map((a) => a.contact_id).filter(Boolean));
    const allowedCompanyIds = new Set((accounts ?? []).map((a) => a.company_id).filter(Boolean));

    const { data: folio, error: folioErr } = await supabase
      .from("folios")
      .select("*")
      .eq("id", body.folio_id)
      .single();
    if (folioErr || !folio) throw new Error("Folio not found");

    if (isClient) {
      const authorized =
        folio.status !== "draft" &&
        ((folio.contact_id && allowedContactIds.has(folio.contact_id)) ||
          (folio.company_id && allowedCompanyIds.has(folio.company_id)));
      let isCollaborator = false;
      if (!authorized && folio.status !== "draft") {
        const { data: collab } = await supabase
          .from("folio_collaborators")
          .select("id")
          .eq("folio_id", folio.id)
          .or(`auth_user_id.eq.${authUser.id},email.ilike.${authUser.email ?? ""}`)
          .limit(1)
          .maybeSingle();
        isCollaborator = Boolean(collab);
      }
      if (!authorized && !isCollaborator) {
        return new Response(JSON.stringify({ error: "FORBIDDEN_FOLIO_ACCESS" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    const { data: plate, error: plateErr } = await supabase
      .from("folio_plates")
      .select("*")
      .eq("id", body.plate_id)
      .eq("folio_id", folio.id)
      .single();
    if (plateErr || !plate) throw new Error("Plate not found in folio");

    const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "0.0.0.0";
    const userAgent = req.headers.get("user-agent") ?? "unknown";
    const nowIso = new Date().toISOString();

    // Record release sign-off if submitted during master request
    let releaseAcceptedAt = folio.release_accepted_at;
    if (body.accept_release && !releaseAcceptedAt) {
      releaseAcceptedAt = nowIso;
      await supabase
        .from("folios")
        .update({
          release_accepted_at: nowIso,
          release_accepted_ip: clientIp,
          release_accepted_by: authUser.id,
        })
        .eq("id", folio.id);
    }

    // Master Download Financial, Dispute & Release Gates
    if (body.asset_kind === "master" && isClient) {
      if (folio.expires_at && new Date(folio.expires_at).getTime() < Date.now()) {
        return new Response(JSON.stringify({ error: "FOLIO_EXPIRED" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (!releaseAcceptedAt) {
        return new Response(
          JSON.stringify({ error: "RELEASE_ACCEPTANCE_REQUIRED: Sign delivery & usage terms before downloading masters." }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      if (folio.booking_id) {
        const { data: bk } = await supabase
          .from("bookings")
          .select("deliverables_locked, total_due_cents, amount_paid_cents, amount_disputed_cents")
          .eq("id", folio.booking_id)
          .single();
        const unpaid = Math.max(0, (bk?.total_due_cents ?? 0) - (bk?.amount_paid_cents ?? 0));
        if (!bk || bk.deliverables_locked || unpaid > 0 || (bk.amount_disputed_cents ?? 0) > 0) {
          return new Response(
            JSON.stringify({ error: "DELIVERABLES_LOCKED: Full booking balance with zero disputes is required." }),
            { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
      }
      if (folio.delivery_mode === "licensed_checkout") {
        const { data: paidOrder } = await supabase
          .from("folio_orders")
          .select("id")
          .eq("folio_id", folio.id)
          .eq("status", "paid")
          .limit(1)
          .maybeSingle();
        if (!paidOrder) {
          return new Response(
            JSON.stringify({ error: "LICENSE_SETTLEMENT_REQUIRED: Complete commercial license checkout to unlock masters." }),
            { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
      } else if (!folio.downloads_unlocked) {
        return new Response(
          JSON.stringify({ error: "MASTERS_LOCKED: Master downloads are not enabled for this viewing room." }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    const objectKey = body.asset_kind === "master" ? plate.master_r2_key : plate.proof_r2_key;
    const ext = objectKey.split(".").pop() || "jpg";
    const downloadFilename =
      body.asset_kind === "master"
        ? `${folio.slug}-plate-${String(plate.plate_number).padStart(2, "0")}.${ext}`
        : undefined;

    const signedUrl = await signR2GetUrl({
      accountId: Deno.env.get("R2_ACCOUNT_ID")!,
      bucket: Deno.env.get("R2_BUCKET_NAME")!,
      objectKey,
      accessKeyId: Deno.env.get("R2_ACCESS_KEY_ID")!,
      secretAccessKey: Deno.env.get("R2_SECRET_ACCESS_KEY")!,
      expiresSeconds: body.asset_kind === "master" ? 600 : 900,
      downloadFilename,
    });

    if (body.asset_kind === "master") {
      const nextLog = [
        ...(Array.isArray(folio.delivery_audit_log) ? folio.delivery_audit_log : []),
        {
          timestamp: nowIso,
          action: "master_downloaded",
          plate_number: plate.plate_number,
          user_id: authUser.id,
          ip: clientIp,
          user_agent: userAgent,
        },
      ];
      await supabase
        .from("folios")
        .update({ delivery_audit_log: nextLog, updated_at: nowIso })
        .eq("id", folio.id);
    }

    return new Response(
      JSON.stringify({
        ok: true,
        url: signedUrl,
        expires_in_seconds: body.asset_kind === "master" ? 600 : 900,
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});