import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface ProvisionRequest {
  folio_id: string;
  email: string;
  full_name?: string;
  access_type: "primary_client" | "collaborator";
  send_invite?: boolean;
  redirect_to?: string;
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
      return new Response(JSON.stringify({ error: "Invalid session" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const caller = userRes.user;

    const body: ProvisionRequest = await req.json();
    if (!body.folio_id || !body.email || !body.access_type) {
      throw new Error("folio_id, email, and access_type are required");
    }

    const cleanEmail = body.email.trim().toLowerCase();
    if (!cleanEmail.includes("@")) {
      throw new Error("Valid email address is required");
    }

    const { data: folio, error: folioErr } = await supabase
      .from("folios")
      .select("id, brand, contact_id, company_id")
      .eq("id", body.folio_id)
      .single();
    if (folioErr || !folio) throw new Error("Folio not found");

    // Check caller authority (explicit staff, or primary client inviting a collaborator to their own folio)
    const { data: callerAccounts } = await supabase
      .from("portal_accounts")
      .select("role, contact_id, company_id")
      .eq("auth_user_id", caller.id);

    const isStaff = (callerAccounts ?? []).some((a) =>
      ["admin", "staff", "owner"].includes(String(a.role))
    );
    const isFolioOwner = (callerAccounts ?? []).some(
      (a) =>
        (folio.contact_id && a.contact_id === folio.contact_id) ||
        (folio.company_id && a.company_id === folio.company_id)
    );

    if (!isStaff && !(body.access_type === "collaborator" && isFolioOwner)) {
      return new Response(JSON.stringify({ error: "FORBIDDEN_PROVISIONING" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // 1. Upsert/resolve canonical platform_contacts record
    let { data: contact } = await supabase
      .from("platform_contacts")
      .select("id, company_id, full_name")
      .ilike("email", cleanEmail)
      .limit(1)
      .maybeSingle();

    if (!contact) {
      const { data: insertedContact, error: insContactErr } = await supabase
        .from("platform_contacts")
        .insert({
          email: cleanEmail,
          full_name: body.full_name?.trim() || cleanEmail.split("@")[0],
          ecosystem_target: folio.brand === "nfinity" ? "NFINITY" : "NMC",
        })
        .select("id, company_id, full_name")
        .single();
      if (insContactErr) throw insContactErr;
      contact = insertedContact;
    }

    // 2. Provision auth.users via Admin API (bypasses public signup lock safely)
    let authUserId: string | null = null;
    let inviteSent = false;

    if (body.send_invite) {
      const { data: invited, error: inviteErr } = await supabase.auth.admin.inviteUserByEmail(
        cleanEmail,
        {
          redirectTo: body.redirect_to,
          data: { full_name: body.full_name?.trim() || contact.full_name },
        }
      );
      if (!inviteErr && invited?.user) {
        authUserId = invited.user.id;
        inviteSent = true;
      }
    }

    if (!authUserId) {
      const { data: created, error: createErr } = await supabase.auth.admin.createUser({
        email: cleanEmail,
        email_confirm: true,
        user_metadata: { full_name: body.full_name?.trim() || contact.full_name },
      });
      if (!createErr && created?.user) {
        authUserId = created.user.id;
      } else {
        // User already exists in auth.users -> resolve ID
        const { data: existingPa } = await supabase
          .from("portal_accounts")
          .select("auth_user_id")
          .eq("contact_id", contact.id)
          .limit(1)
          .maybeSingle();
        if (existingPa?.auth_user_id) {
          authUserId = existingPa.auth_user_id;
        } else {
          const { data: listRes } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
          const found = (listRes?.users ?? []).find(
            (u) => (u.email ?? "").toLowerCase() === cleanEmail
          );
          authUserId = found?.id ?? null;
        }
      }
    }

    // 3. Ensure portal_accounts links auth_user_id -> contact_id with role 'client' (never downgrades staff)
    if (authUserId) {
      const { data: existingAcct } = await supabase
        .from("portal_accounts")
        .select("auth_user_id, role, contact_id")
        .eq("auth_user_id", authUserId)
        .maybeSingle();

      if (!existingAcct) {
        await supabase.from("portal_accounts").insert({
          auth_user_id: authUserId,
          role: "client",
          contact_id: contact.id,
          company_id: contact.company_id ?? null,
        });
      } else if (String(existingAcct.role) === "client" && !existingAcct.contact_id) {
        await supabase
          .from("portal_accounts")
          .update({ contact_id: contact.id, company_id: contact.company_id ?? null })
          .eq("auth_user_id", authUserId);
      }
    }

    // 4. Attach to Folio (primary client or collaborator)
    if (body.access_type === "primary_client") {
      await supabase
        .from("folios")
        .update({
          contact_id: contact.id,
          company_id: contact.company_id ?? folio.company_id,
          updated_at: new Date().toISOString(),
        })
        .eq("id", folio.id);
    } else {
      await supabase.from("folio_collaborators").upsert(
        {
          folio_id: folio.id,
          email: cleanEmail,
          contact_id: contact.id,
          auth_user_id: authUserId,
          invited_by: caller.id,
        },
        { onConflict: "folio_id,email" }
      );
    }

    return new Response(
      JSON.stringify({
        ok: true,
        contact_id: contact.id,
        auth_user_id: authUserId,
        invite_sent: inviteSent,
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