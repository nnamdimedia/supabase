import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getGoogleAccessToken } from "../_shared/google-auth.ts";

async function syncCalendarDelta(
  supabase: SupabaseClient,
  accessToken: string,
  channelRow: {
    id: string;
    resource_id: string;
    google_calendar_id: string;
    sync_token: string | null;
  }
) {
  const calId = encodeURIComponent(channelRow.google_calendar_id);
  let pageToken: string | undefined;
  let nextSyncToken: string | undefined;

  do {
    const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${calId}/events`);
    url.searchParams.set("singleEvents", "true");
    if (pageToken) url.searchParams.set("pageToken", pageToken);

    if (channelRow.sync_token) {
      url.searchParams.set("syncToken", channelRow.sync_token);
    } else {
      // Initial baseline sync: 30 days back through 365 days ahead
      url.searchParams.set("timeMin", new Date(Date.now() - 30 * 86_400_000).toISOString());
    }

    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    // If syncToken expired (HTTP 410 Gone), clear token and re-run full baseline sync
    if (res.status === 410) {
      await supabase
        .from("google_calendar_channels")
        .update({ sync_token: null })
        .eq("id", channelRow.id);
      return syncCalendarDelta(supabase, accessToken, { ...channelRow, sync_token: null });
    }

    const data = await res.json();
    if (!res.ok) {
      throw new Error(`Google Calendar delta sync error: ${JSON.stringify(data)}`);
    }

    for (const item of data.items ?? []) {
      // Skip events created by our own booking engine
      if (item.extendedProperties?.private?.nmc_booking_id) continue;

      // Remove deleted or "Free" (transparent) events from resource_blocks
      if (item.status === "cancelled" || item.transparency === "transparent") {
        await supabase
          .from("resource_blocks")
          .delete()
          .eq("resource_id", channelRow.resource_id)
          .eq("external_event_id", item.id);
        continue;
      }

      const startIso = item.start?.dateTime ?? (item.start?.date ? `${item.start.date}T00:00:00-05:00` : null);
      const endIso = item.end?.dateTime ?? (item.end?.date ? `${item.end.date}T23:59:59-05:00` : null);
      if (!startIso || !endIso) continue;

      await supabase.from("resource_blocks").upsert(
        {
          resource_id: channelRow.resource_id,
          kind: "external_gcal",
          starts_at: startIso,
          ends_at: endIso,
          reason: item.summary ? `Google Calendar: ${item.summary}` : "Google Calendar Busy Block",
          external_event_id: item.id,
        },
        { onConflict: "resource_id,external_event_id" }
      );
    }

    pageToken = data.nextPageToken;
    nextSyncToken = data.nextSyncToken;
  } while (pageToken);

  if (nextSyncToken) {
    await supabase
      .from("google_calendar_channels")
      .update({ sync_token: nextSyncToken, updated_at: new Date().toISOString() })
      .eq("id", channelRow.id);
  }
}

serve(async (req) => {
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  try {
    const accessToken = await getGoogleAccessToken();
    const channelId = req.headers.get("x-goog-channel-id");
    const resourceState = req.headers.get("x-goog-resource-state");

    // ------------------------------------------------------------------------
    // PATH 1: GOOGLE CALENDAR PUSH NOTIFICATION WEBHOOK
    // ------------------------------------------------------------------------
    if (channelId) {
      if (resourceState === "sync") {
        return new Response("ok", { status: 200 });
      }

      const { data: channelRow } = await supabase
        .from("google_calendar_channels")
        .select("*")
        .eq("channel_id", channelId)
        .single();

      if (channelRow) {
        await syncCalendarDelta(supabase, accessToken, channelRow);
      }

      return new Response("ok", { status: 200 });
    }

    // ------------------------------------------------------------------------
    // PATH 2: REGISTER / RENEW 28-DAY PUSH WATCH CHANNELS FOR ALL RESOURCES
    // ------------------------------------------------------------------------
    const body = await req.json().catch(() => ({}));
    if (body.action === "register_watches") {
      const webhookUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/gcal-inbound-sync`;

      const { data: resources } = await supabase
        .from("resources")
        .select("id, name, google_calendar_id")
        .eq("is_active", true)
        .not("google_calendar_id", "is", null);

      const results = [];

      for (const resItem of resources ?? []) {
        const newChannelId = crypto.randomUUID();
        const expirationMs = Date.now() + 28 * 24 * 3_600_000; // 28 days

        const watchRes = await fetch(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(resItem.google_calendar_id)}/events/watch`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              id: newChannelId,
              type: "web_hook",
              address: webhookUrl,
              expiration: expirationMs,
            }),
          }
        );

        const watchData = await watchRes.json();
        if (!watchRes.ok) {
          throw new Error(`Watch registration failed for ${resItem.name}: ${JSON.stringify(watchData)}`);
        }

        const { data: savedChannel } = await supabase
          .from("google_calendar_channels")
          .upsert(
            {
              resource_id: resItem.id,
              google_calendar_id: resItem.google_calendar_id,
              channel_id: newChannelId,
              google_resource_id: watchData.resourceId,
              expires_at: new Date(Number(watchData.expiration)).toISOString(),
              updated_at: new Date().toISOString(),
            },
            { onConflict: "resource_id" }
          )
          .select()
          .single();

        if (savedChannel) {
          await syncCalendarDelta(supabase, accessToken, savedChannel);
        }

        results.push({ resource: resItem.name, channel_id: newChannelId, expires_at: savedChannel?.expires_at });
      }

      return new Response(JSON.stringify({ registered: results }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ error: "Invalid request" }), { status: 400 });
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
});
