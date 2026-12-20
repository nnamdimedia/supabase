const ALLOWED_ORIGIN_REGEX =
  /^https:\/\/([a-z0-9-]+\.)?(charlesnnamdi|nfinitystudios)\.com$/i;

const LOCAL_ORIGINS = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
]);

export function resolveAllowedOrigin(req: Request): string {
  const origin = req.headers.get("origin") ?? "";
  if (ALLOWED_ORIGIN_REGEX.test(origin) || LOCAL_ORIGINS.has(origin)) {
    return origin;
  }
  return "https://www.charlesnnamdi.com";
}

export function buildCorsHeaders(req: Request, extraHeaders = ""): Record<string, string> {
  const baseHeaders = "authorization, x-client-info, apikey, content-type";
  return {
    "Access-Control-Allow-Origin": resolveAllowedOrigin(req),
    "Access-Control-Allow-Headers": extraHeaders ? `${baseHeaders}, ${extraHeaders}` : baseHeaders,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Vary": "Origin",
  };
}