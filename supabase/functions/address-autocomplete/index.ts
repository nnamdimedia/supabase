import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { buildCorsHeaders } from "../_shared/cors.ts";

const STUDIO_ORIGIN_COORDS = { latitude: 39.128732, longitude: -84.5359483 };

serve(async (req) => {
  const cors = buildCorsHeaders(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  try {
    const apiKey = Deno.env.get("GOOGLE_MAPS_API_KEY");
    if (!apiKey) throw new Error("Missing GOOGLE_MAPS_API_KEY secret");

    const body = await req.json();
    const action = body.action === "details" ? "details" : "autocomplete";
    const sessionToken = typeof body.sessionToken === "string" ? body.sessionToken.trim() : "";

    if (action === "details") {
      const placeId = typeof body.placeId === "string" ? body.placeId.trim() : "";
      if (!placeId) throw new Error("Missing placeId");
      const qs = sessionToken ? `?sessionToken=${encodeURIComponent(sessionToken)}` : "";
      const res = await fetch(
        `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}${qs}`,
        {
          headers: {
            "X-Goog-Api-Key": apiKey,
            "X-Goog-FieldMask": "formattedAddress,location",
          },
        }
      );
      if (!res.ok) throw new Error(`Places details error: ${await res.text()}`);
      const data = await res.json();
      return new Response(
        JSON.stringify({
          ok: true,
          formattedAddress: data.formattedAddress || "",
          location: data.location || null,
        }),
        { status: 200, headers: { ...cors, "Content-Type": "application/json" } }
      );
    }

    const input = typeof body.input === "string" ? body.input.trim() : "";
    if (input.length < 4) {
      return new Response(JSON.stringify({ ok: true, suggestions: [] }), {
        status: 200,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    const res = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": "suggestions.placePrediction.placeId,suggestions.placePrediction.text.text",
      },
      body: JSON.stringify({
        input,
        sessionToken: sessionToken || undefined,
        includedRegionCodes: ["us"],
        locationBias: {
          circle: {
            center: STUDIO_ORIGIN_COORDS,
            radius: 50000.0,
          },
        },
      }),
    });
    if (!res.ok) throw new Error(`Places autocomplete error: ${await res.text()}`);
    const data = await res.json();
    const suggestions = (data.suggestions ?? [])
      .map((s: Record<string, Record<string, unknown>>) => ({
        placeId: String(s?.placePrediction?.placeId || ""),
        description: String((s?.placePrediction?.text as Record<string, unknown> | undefined)?.text || ""),
      }))
      .filter((s: { placeId: string; description: string }) => s.placeId && s.description);

    return new Response(JSON.stringify({ ok: true, suggestions }), {
      status: 200,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      { status: 400, headers: { ...cors, "Content-Type": "application/json" } }
    );
  }
});