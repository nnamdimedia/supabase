import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { buildCorsHeaders } from "../_shared/cors.ts";

interface LookupRequest {
  date?: string;      // YYYY-MM-DD
  query?: string;
  daysBack?: number;
}

interface NormalizedEvent {
  id: string;
  summary: string;
  date: string;
  location: string;
  provider: "google";
}

async function getGoogleAccessToken(): Promise<string> {
  const clientId = Deno.env.get("GOOGLE_CLIENT_ID") ?? "";
  const clientSecret = Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "";
  const refreshToken = Deno.env.get("GOOGLE_CALENDAR_REFRESH_TOKEN") ?? "";

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Missing Google Calendar OAuth secrets.");
  }

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });

  if (!res.ok) {
    throw new Error(`Google token refresh failed (${res.status})`);
  }
  const data = await res.json();
  return data.access_token;
}

serve(async (req) => {
  const cors = buildCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }

  try {
    const body: LookupRequest = await req.json().catch(() => ({}));
    const accessToken = await getGoogleAccessToken();

    const anchor = body.date ? new Date(`${body.date}T12:00:00Z`) : new Date();
    const daysBack = Math.min(Math.max(body.daysBack ?? 14, 1), 180);
    const timeMin = new Date(anchor.getTime() - daysBack * 86_400_000).toISOString();
    const timeMax = new Date(anchor.getTime() + 7 * 86_400_000).toISOString();

    const params = new URLSearchParams({
      timeMin,
      timeMax,
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "25",
    });
    if (body.query?.trim()) {
      params.set("q", body.query.trim());
    }

    const calendarId = encodeURIComponent(
      Deno.env.get("GOOGLE_CALENDAR_ID") ?? "primary"
    );
    const calRes = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?${params.toString()}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );

    if (!calRes.ok) {
      throw new Error(`Google Calendar API error (${calRes.status})`);
    }
    const calData = await calRes.json();

    const events: NormalizedEvent[] = (calData.items ?? [])
      .filter((item: any) => item.status !== "cancelled")
      .map((item: any) => {
        const rawStart: string = item.start?.dateTime || item.start?.date || "";
        return {
          id: item.id,
          summary: item.summary || "(Untitled Event)",
          date: rawStart.slice(0, 10),
          location: item.location || "",
          provider: "google",
        };
      });

    return new Response(JSON.stringify({ ok: true, events }), {
      status: 200,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  } catch (err: any) {
    return new Response(
      JSON.stringify({ ok: false, error: err?.message ?? "Lookup failed" }),
      { status: 500, headers: { ...cors, "Content-Type": "application/json" } }
    );
  }
});