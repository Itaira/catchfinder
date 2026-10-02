// Typed HTTP errors → { error: { message } } responses (the shape the
// extension's cloudRequest() reads).
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export function errorResponse(e: unknown, headers: HeadersInit = {}): Response {
  const err = e instanceof HttpError ? e : new HttpError(500, "Internal error");
  if (!(e instanceof HttpError)) console.error("[cf] unhandled", e);
  return new Response(JSON.stringify({ error: { message: err.message } }), {
    status: err.status,
    headers: { "content-type": "application/json", ...headers }
  });
}
