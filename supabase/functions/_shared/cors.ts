// The extension's service worker calls us from chrome-extension://<id>;
// ALLOWED_ORIGIN pins it in production, "*" in local dev.
export function corsHeaders(origin = Deno.env.get("ALLOWED_ORIGIN") || "*"): Record<string, string> {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
    "access-control-allow-methods": "GET, POST, OPTIONS"
  };
}
export function handleOptions(req: Request): Response | null {
  return req.method === "OPTIONS" ? new Response(null, { status: 204, headers: corsHeaders() }) : null;
}
