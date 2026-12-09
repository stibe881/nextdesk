// Button «Anpassung bestätigen» in the «HR melden» mail (#hr-bestaetigung=<token>).

export type AbacusHrState = "open" | "done" | "closed";

export type AbacusHrPreview = {
  state: AbacusHrState;
  personName: string | null;
  message: string | null;
};

const HASH_PREFIX = "#hr-bestaetigung=";

export function isAbacusHrHash(hash: string): boolean {
  return hash.startsWith(HASH_PREFIX);
}

export function abacusHrTokenFromHash(hash: string): string | null {
  if (!isAbacusHrHash(hash)) return null;
  let token: string;
  try {
    token = decodeURIComponent(hash.slice(HASH_PREFIX.length));
  } catch {
    return null;
  }
  return /^[0-9a-f]{64}$/.test(token) ? token : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseAbacusHrResponse(value: unknown): AbacusHrPreview | null {
  if (typeof value !== "object" || value === null) return null;
  const data = (value as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return null;
  const row = data as Record<string, unknown>;
  if (row.state !== "open" && row.state !== "done" && row.state !== "closed")
    return null;
  return {
    state: row.state,
    personName: text(row.personName),
    message: text(row.message),
  };
}

export function abacusHrErrorText(code: string): string {
  switch (code) {
    case "token_invalid":
      return "Dieser Link ist ungültig. Bitte den Button in der E-Mail verwenden.";
    case "not_configured":
      return "nextDesk ist hier nicht eingerichtet.";
    default:
      return "Die Bestätigung ist nicht gelungen. Bitte später erneut versuchen.";
  }
}
