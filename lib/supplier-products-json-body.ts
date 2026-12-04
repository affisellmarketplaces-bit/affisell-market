/**
 * Reads the JSON body of a supplier product write (POST /api/supplier/products, PUT / PATCH /api/supplier/products/[id]).
 *
 * `await req.json()` throws on an empty or malformed body; uncaught, that surfaced as a 500 (an Affisell fault) for what
 * is a client mistake. A body that parses but is not a plain object (null, an array, a string) used to reach the field
 * readers and fail later in unpredictable ways. Both now answer 400 `invalid_json` before anything is read or written.
 */
export type SupplierProductJsonBody =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: Response }

function invalidJson(): Response {
  return Response.json({ error: "invalid_json" }, { status: 400 })
}

export async function readSupplierProductJsonBody(req: Request): Promise<SupplierProductJsonBody> {
  let parsed: unknown
  try {
    parsed = await req.json()
  } catch {
    return { ok: false, response: invalidJson() }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: invalidJson() }
  }
  return { ok: true, body: parsed as Record<string, unknown> }
}
