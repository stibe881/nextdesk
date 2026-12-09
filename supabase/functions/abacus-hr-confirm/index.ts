import { withSupabase } from "@supabase/server";
import { corsHeaders, isRecord } from "../_shared/http.ts";

// Public endpoint (verify_jwt = false) for the button «Anpassung bestätigen»
// in the «HR melden» mail (Abacus-Import, migration 0422). The web page
// /#hr-bestaetigung=<token> first asks for a preview, then confirms.
//   POST { token }                 -> preview (changes nothing)
//   POST { token, confirm: true }  -> confirms; the card disappears in nextDesk
const MAX_BYTES = 4 * 1024;
const TOKEN = /^[0-9a-f]{64}$/;

function respond(
  request: Request,
  body: Record<string, unknown>,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(request),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

const failure = (request: Request, code: string, status: number) =>
  respond(request, { error: { code } }, status);

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

const handler = withSupabase(
  { auth: "none", cors: "disabled", errors: { detailed: false } },
  async (request, context) => {
    const raw = await request.text().catch(() => "");
    if (raw.length > MAX_BYTES) return failure(request, "invalid_request", 400);
    let body: unknown = null;
    try {
      body = JSON.parse(raw);
    } catch {
      return failure(request, "invalid_request", 400);
    }
    if (!isRecord(body) || typeof body.token !== "string" || !TOKEN.test(body.token))
      return failure(request, "token_invalid", 404);

    const result = await context.supabaseAdmin.rpc(
      body.confirm === true ? "abacus_hr_notice_confirm" : "abacus_hr_notice_preview",
      { p_token: body.token },
    );
    if (result.error || !isRecord(result.data))
      return failure(request, "unavailable", 503);
    const state = text(result.data.state);
    if (!state || state === "invalid") return failure(request, "token_invalid", 404);
    return respond(request, {
      data: {
        state,
        personName: text(result.data.personName),
        message: body.confirm === true ? null : text(result.data.message),
      },
    });
  },
);

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    if (request.method !== "POST") {
      return new Response(null, {
        status: 405,
        headers: { ...corsHeaders(request), Allow: "POST, OPTIONS" },
      });
    }
    try {
      return await handler(request);
    } catch {
      return failure(request, "failed", 500);
    }
  },
};
